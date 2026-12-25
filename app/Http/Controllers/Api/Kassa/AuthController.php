<?php

namespace App\Http\Controllers\Api\Kassa;

use App\Models\Kassa\Employee;
use App\Models\Kassa\Store;
use App\Models\Kassa\Token;
use App\Rules\KassaPin;
use App\Services\Kassa\KassaDemoService;
use App\Support\Kassa\PinGuard;
use App\Support\Kassa\Presenter;
use App\Support\Kassa\StoreContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Hash;
use Illuminate\Validation\ValidationException;

class AuthController extends KassaController
{
    /**
     * Экран входа: магазины, сотрудники выбранного магазина (его продавцы и владельцы), нужна ли первая настройка.
     * Телефон помнит свой магазин и передаёт его в ?store_id; без него показывается первый магазин.
     */
    public function options(Request $request, StoreContext $context): JsonResponse
    {
        $setup = $this->setupState();
        $store = $this->storeFor($request->query('store_id'));
        if ($store) {
            $context->set($store);
        }

        return response()->json([
            'store' => $store?->only(['id', 'name']), // магазина нет до первой настройки
            'stores' => Store::orderBy('id')->get(['id', 'name'])->map(fn ($s) => ['id' => $s->id, 'name' => $s->name])->all(),
            'needs_setup' => ! Employee::withoutGlobalScopes()->exists(),
            'employees' => ! $store ? [] : Employee::where('active', true)->orderByRaw("CASE WHEN role = 'owner' THEN 0 ELSE 1 END")->orderBy('name')
                ->get(['id', 'name', 'role'])->map(fn ($e) => ['id' => $e->id, 'name' => $e->name, 'role' => $e->role])->all(),
            'demo_hint' => $store?->is_demo && KassaDemoService::allowed() ? KassaDemoService::hint() : null,
            'demo_available' => KassaDemoService::allowed(),
            'setup_code_required' => $setup['required'],
            'setup_ready' => $setup['ready'],
        ]);
    }

    /** Магазин по id из запроса или первый; null, если магазинов ещё нет. */
    private function storeFor(mixed $id): ?Store
    {
        return (is_numeric($id) ? Store::find((int) $id) : null) ?? Store::query()->orderBy('id')->first();
    }

    /**
     * Код установки обязателен, если задан KASSA_SETUP_CODE или сервер рабочий (APP_ENV=production).
     * На рабочем сервере без кода мастер закрыт — так магазин не займёт посторонний.
     */
    private function setupState(): array
    {
        $code = (string) config('kassa.setup_code');
        $production = app()->environment('production');

        return ['code' => $code, 'required' => $code !== '' || $production, 'ready' => $code !== '' || ! $production];
    }

    /**
     * Первая настройка: доступна, пока нет ни одного сотрудника.
     * Одновременные запросы идут по очереди: второй увидит, что касса уже настроена, и второго владельца не создаст.
     */
    public function setup(Request $request, KassaDemoService $demo): JsonResponse
    {
        return Cache::lock('kassa-setup', 60)->block(20, fn () => $this->firstSetup($request, $demo));
    }

    private function firstSetup(Request $request, KassaDemoService $demo): JsonResponse
    {
        if (Employee::withoutGlobalScopes()->exists()) {
            return response()->json(['message' => 'Касса уже настроена — войдите по PIN'], 409);
        }

        $setup = $this->setupState();
        if (! $setup['ready']) {
            return response()->json(['message' => 'Мастер установки закрыт: задайте KASSA_SETUP_CODE в файле .env на сервере'], 403);
        }
        if ($setup['required'] && ! hash_equals($setup['code'], (string) $request->input('setup_code'))) {
            throw ValidationException::withMessages(['setup_code' => 'Неверный код установки — он задан в KASSA_SETUP_CODE в файле .env на сервере']);
        }

        if ($request->boolean('demo')) {
            if (! KassaDemoService::allowed()) {
                return response()->json(['message' => 'Демо-данные на этом сервере отключены'], 404);
            }
            $demo->load();
            $owner = Employee::withoutGlobalScopes()->where('role', 'owner')->orderBy('id')->firstOrFail();
        } else {
            $data = $this->check($request, [
                'store_name' => 'required|string|max:60',
                'owner_name' => 'required|string|max:60',
                'pin' => ['required', new KassaPin],
            ]);
            $owner = DB::transaction(function () use ($data) {
                Store::current()->update(['name' => trim($data['store_name'])]);

                return Employee::create(['name' => trim($data['owner_name']), 'role' => 'owner', 'pin' => $data['pin']]);
            });
        }

        return $this->session($owner, Store::query()->orderBy('id')->firstOrFail(), 201);
    }

    /**
     * Вход по PIN. Продавец попадает в свой магазин, владелец — в магазин телефона (store_id) или в первый.
     */
    public function login(Request $request, PinGuard $guard): JsonResponse
    {
        $data = $this->check($request, [
            'employee_id' => 'required|integer',
            'pin' => 'required|digits_between:4,6',
            'store_id' => 'nullable|integer',
            'device' => 'nullable|string|max:120',
        ]);

        $device = $data['device'] ?? null;
        $employee = Employee::withoutGlobalScopes()->where('active', true)->find($data['employee_id']);
        if ($refusal = $guard->deny((int) $data['employee_id'], $employee, $device, (string) $request->ip())) {
            return response()->json(['message' => $refusal], 429);
        }
        if (! $employee || ! Hash::check($data['pin'], $employee->pin)) {
            throw ValidationException::withMessages(['pin' => 'Неверный PIN']);
        }
        $guard->passed($employee, $device, (string) $request->ip());

        $store = $employee->isOwner() ? $this->storeFor($data['store_id'] ?? null) : Store::find($employee->store_id);
        if (! $store) {
            throw ValidationException::withMessages(['employee_id' => 'Магазин сотрудника не найден — обратитесь к владельцу']);
        }

        return $this->session($employee, $store);
    }

    /** Проверка связи для офлайн-очереди: сервер доступен и вход ещё действует. */
    public function ping(): JsonResponse
    {
        return response()->json(['ok' => true, 'store_id' => Store::current()->id, 'time' => now()->toIso8601String()]);
    }

    public function logout(Request $request): JsonResponse
    {
        $request->attributes->get('kassa_token')?->delete();

        return response()->json(['ok' => true]);
    }

    private function session(Employee $employee, Store $store, int $status = 200): JsonResponse
    {
        app(StoreContext::class)->set($store);
        [$token, $plain] = Token::issue($employee, $store);

        return response()->json([
            'token' => $plain,
            'device' => app(PinGuard::class)->deviceKey($token),
            'employee' => Presenter::employee($employee, $employee),
            'store' => Presenter::store($store),
        ], $status);
    }
}
