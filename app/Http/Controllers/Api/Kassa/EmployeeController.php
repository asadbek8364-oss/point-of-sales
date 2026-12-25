<?php

namespace App\Http\Controllers\Api\Kassa;

use App\Models\Kassa\Employee;
use App\Rules\KassaPin;
use App\Services\Kassa\KassaReportService;
use App\Support\Kassa\PinGuard;
use App\Support\Kassa\Presenter;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class EmployeeController extends KassaController
{
    public function __construct(private readonly KassaReportService $reports) {}

    public function index(Request $request): JsonResponse
    {
        return response()->json(['employees' => $this->reports->employees($this->me($request))]);
    }

    public function show(Request $request, Employee $employee): JsonResponse
    {
        return response()->json($this->reports->employeeDetail($employee, $this->me($request)));
    }

    public function store(Request $request): JsonResponse
    {
        $data = $this->check($request, $this->rules(pinRequired: true));
        $employee = Employee::create($this->clean($data) + ['active' => true]);

        return response()->json(['employee' => Presenter::employee($employee, $this->me($request))], 201);
    }

    /** После смены PIN или роли входы сотрудника закрываются; кто меняет PIN себе, остаётся в кассе на этом устройстве. */
    public function update(Request $request, Employee $employee, PinGuard $guard): JsonResponse
    {
        $me = $this->me($request);
        $data = $this->clean($this->check($request, $this->rules(pinRequired: false)));
        $newRole = $data['role'] !== $employee->role;
        if ($newRole && $employee->isOwner() && $this->isLastOwner($employee)) {
            throw ValidationException::withMessages(['role' => 'В магазине должен остаться хотя бы один владелец']);
        }
        if ($newRole && $employee->is($me)) {
            throw ValidationException::withMessages(['role' => 'Нельзя сменить роль самому себе — это может сделать другой владелец']);
        }

        DB::transaction(function () use ($request, $employee, $data, $newRole) {
            $employee->update($data);
            if ($newRole || isset($data['pin'])) {
                $employee->tokens()->whereKeyNot($request->attributes->get('kassa_token')->id)->delete();
            }
        });
        if (isset($data['pin'])) {
            $guard->reset($employee->id);
        }

        return response()->json(['employee' => Presenter::employee($employee, $me)]);
    }

    /** Отключить или вернуть сотрудника. Отключение сразу закрывает его входы. */
    public function toggle(Request $request, Employee $employee): JsonResponse
    {
        if ($employee->active && $employee->isOwner() && $this->isLastOwner($employee)) {
            throw ValidationException::withMessages(['employee_id' => 'Нельзя отключить единственного владельца']);
        }
        if ($employee->is($this->me($request))) {
            throw ValidationException::withMessages(['employee_id' => 'Нельзя отключить самого себя']);
        }
        $employee->update(['active' => ! $employee->active]);
        if (! $employee->active) {
            $employee->tokens()->delete();
        }

        return response()->json(['employee' => Presenter::employee($employee, $this->me($request))]);
    }

    private function rules(bool $pinRequired): array
    {
        return [
            'name' => 'required|string|max:60',
            'role' => ['required', Rule::in(Employee::ROLES)],
            'phone' => 'nullable|string|max:20',
            'pin' => [$pinRequired ? 'required' : 'nullable', new KassaPin],
            'rights' => 'nullable|array:'.implode(',', Employee::RIGHTS),
            'rights.*' => 'boolean',
        ];
    }

    private function clean(array $data): array
    {
        $data['name'] = trim($data['name']);
        $phone = trim((string) ($data['phone'] ?? ''));
        $data['phone'] = $phone === '' || $phone === '+998' ? null : $phone;
        if (empty($data['pin'])) {
            unset($data['pin']);
        }
        foreach ($data['rights'] ?? [] as $right => $allowed) {
            $data["can_{$right}"] = (bool) $allowed;
        }
        unset($data['rights']);

        return $data;
    }

    private function isLastOwner(Employee $employee): bool
    {
        return ! Employee::where('role', 'owner')->where('active', true)->whereKeyNot($employee->id)->exists();
    }
}
