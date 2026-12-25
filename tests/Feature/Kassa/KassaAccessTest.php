<?php

namespace Tests\Feature\Kassa;

use App\Models\Kassa\Employee;
use App\Models\Kassa\Income;
use App\Models\Kassa\Product;
use App\Models\Kassa\ProductChange;
use App\Models\Kassa\Store;
use App\Models\Kassa\Token;
use App\Support\Kassa\PinGuard;
use App\Support\Kassa\StoreContext;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Log;
use Tests\TestCase;

/** Защита входа от подбора PIN, срок и отзыв входов, права продавца, журнал изменений товаров. */
class KassaAccessTest extends TestCase
{
    use KassaHelpers;
    use RefreshDatabase;

    private const SHOP = '203.0.113.5';

    private Employee $owner;

    private Employee $seller;

    protected function setUp(): void
    {
        parent::setUp();
        Store::current()->update(['name' => 'Тестовый магазин']);
        $this->owner = Employee::create(['name' => 'Владелец', 'role' => 'owner', 'phone' => '+998 90 912-45-67', 'pin' => '5728']);
        $this->seller = Employee::create(['name' => 'Азиз', 'role' => 'seller', 'phone' => '+998 93 541-20-18', 'pin' => '2846']);
    }

    private function login(Employee $e, string $pin, string $ip = self::SHOP, ?string $device = null)
    {
        return $this->withServerVariables(['REMOTE_ADDR' => $ip])
            ->postJson('/api/kassa/login', ['employee_id' => $e->id, 'pin' => $pin, 'device' => $device]);
    }

    private function editEmployee(Employee $e, array $extra)
    {
        return $this->putJson("/api/kassa/employees/{$e->id}", $extra + ['name' => $e->name, 'role' => $e->role, 'phone' => $e->phone]);
    }

    private function productForm(Product $p, array $extra = []): array
    {
        return $extra + $p->only(['name', 'category', 'barcode', 'buy_price', 'sell_price', 'min_stock']);
    }

    // --- вход -------------------------------------------------------------------------------------------------

    public function test_wrong_pins_from_outside_do_not_lock_the_shop_out(): void
    {
        $device = $this->login($this->seller, '2846')->assertOk()->json('device');

        for ($i = 0; $i < 5; $i++) {
            $this->login($this->seller, '000'.$i, '198.51.100.7')->assertUnprocessable();
        }
        $this->login($this->seller, '2846', '198.51.100.7')->assertStatus(429); // подбирающий остановлен

        $this->login($this->seller, '2846', self::SHOP, $device)->assertOk();   // телефон продавца работает
        $this->login($this->seller, '2846', self::SHOP)->assertOk();            // и новый телефон в магазине тоже
    }

    public function test_known_device_has_its_own_attempts(): void
    {
        $device = $this->login($this->seller, '2846')->json('device');
        for ($i = 0; $i < 5; $i++) {
            $this->login($this->seller, '000'.$i, self::SHOP, $device)->assertUnprocessable();
        }

        $this->login($this->seller, '2846', self::SHOP, $device)->assertStatus(429);
        $this->login($this->seller, '2846', '198.51.100.7', $device)->assertStatus(429); // смена адреса не помогает
        $this->login($this->seller, '2846', self::SHOP)->assertOk();
    }

    public function test_device_key_is_personal_and_cannot_be_forged(): void
    {
        $key = $this->login($this->seller, '2846')->json('device');
        for ($i = 0; $i < 5; $i++) {
            $this->login($this->owner, '000'.$i, self::SHOP, $key)->assertUnprocessable();
        }

        // ключ продавца, выдуманный и пустой ключи — одно и то же незнакомое устройство
        foreach ([$key, '1.'.str_repeat('a', 64), '1.', '.', null] as $foreign) {
            $this->login($this->owner, '5728', self::SHOP, $foreign)->assertStatus(429);
        }
    }

    public function test_guessing_from_many_addresses_closes_only_new_devices(): void
    {
        Log::spy();
        $device = $this->login($this->seller, '2846')->json('device');
        for ($i = 1; $i <= PinGuard::MAX_STRANGER_ATTEMPTS; $i++) {
            $this->login($this->seller, '0000', "198.51.100.{$i}")->assertUnprocessable();
        }

        $this->login($this->seller, '2846', '192.0.2.1')->assertStatus(429)
            ->assertJsonPath('message', 'Слишком много неверных PIN с незнакомых устройств. Войдите с телефона, где вы уже работали, или попросите владельца сменить вам PIN.');
        $this->login($this->seller, '2846', '192.0.2.2')->assertStatus(429);
        Log::shouldHaveReceived('warning')->once();
        $this->login($this->seller, '2846', '192.0.2.3', $device)->assertOk();

        // владелец видит это в карточке сотрудника; новый PIN открывает вход
        $this->withToken($this->login($this->owner, '5728')->json('token'));
        $this->getJson("/api/kassa/employees/{$this->seller->id}")->assertOk()->assertJsonPath('employee.login_blocked', true);
        $this->editEmployee($this->seller, ['pin' => '7391'])->assertOk()->assertJsonPath('employee.login_blocked', false);
        $this->login($this->seller, '7391', '192.0.2.4')->assertOk();
    }

    public function test_ipv6_network_counts_as_one_address(): void
    {
        for ($i = 1; $i <= 5; $i++) {
            $this->login($this->seller, '0000', "2001:db8:1:2::{$i}")->assertUnprocessable();
        }

        $this->login($this->seller, '2846', '2001:db8:1:2:ffff::9')->assertStatus(429);
        $this->login($this->seller, '2846', '2001:db8:1:3::1')->assertOk();
    }

    public function test_login_screen_does_not_create_a_store(): void
    {
        Employee::query()->delete();
        Store::query()->delete();
        app(StoreContext::class)->forget();

        $this->getJson('/api/kassa/options')->assertOk()
            ->assertJsonPath('needs_setup', true)
            ->assertJsonPath('store', null)
            ->assertJsonPath('stores', [])
            ->assertJsonPath('employees', []);
        $this->assertSame(0, Store::count());

        $this->postJson('/api/kassa/setup', ['store_name' => 'Smart Case', 'owner_name' => 'Ойбек', 'pin' => '5728'])->assertCreated();
        $this->assertSame(['Smart Case'], Store::pluck('name')->all());
    }

    // --- срок и отзыв входов ----------------------------------------------------------------------------------

    public function test_new_pin_closes_other_sessions(): void
    {
        $sellerPhone = $this->login($this->seller, '2846')->json('token');
        $ownerTablet = $this->login($this->owner, '5728')->json('token');
        $ownerPhone = $this->login($this->owner, '5728')->json('token');

        $this->withToken($ownerPhone);
        $this->editEmployee($this->seller, ['name' => 'Азиз Рахимов'])->assertOk();
        $this->withToken($sellerPhone)->getJson('/api/kassa/ping')->assertOk(); // имя сменили — вход остаётся

        $this->withToken($ownerPhone);
        $this->editEmployee($this->seller, ['pin' => '7391'])->assertOk();
        $this->withToken($sellerPhone)->getJson('/api/kassa/ping')->assertUnauthorized();

        $this->withToken($ownerPhone);
        $this->editEmployee($this->owner, ['pin' => '8264'])->assertOk();
        $this->getJson('/api/kassa/ping')->assertOk();                          // здесь PIN и меняли
        $this->withToken($ownerTablet)->getJson('/api/kassa/ping')->assertUnauthorized();
    }

    public function test_role_change_closes_sessions_and_own_role_cannot_be_changed(): void
    {
        $partner = Employee::create(['name' => 'Партнёр', 'role' => 'owner', 'pin' => '9184']);
        $partnerPhone = $this->login($partner, '9184')->json('token');
        $this->withToken($this->login($this->owner, '5728')->json('token'));

        $this->editEmployee($this->owner, ['role' => 'seller'])->assertUnprocessable()->assertJsonValidationErrors('role');
        $this->editEmployee($partner, ['role' => 'seller'])->assertOk()->assertJsonPath('employee.role', 'seller');
        $this->withToken($partnerPhone)->getJson('/api/kassa/ping')->assertUnauthorized();
        $this->assertTrue($this->owner->fresh()->isOwner());
    }

    public function test_session_is_extended_by_activity_but_not_forever(): void
    {
        config(['kassa.token_ttl_days' => 30, 'kassa.token_max_days' => 90]);
        $this->withToken($this->login($this->seller, '2846')->json('token'));

        foreach ([25, 25, 25] as $days) {
            $this->travel($days)->days();
            $this->getJson('/api/kassa/ping')->assertOk();
        }
        $this->travel(16)->days(); // 91-й день после ввода PIN
        $this->getJson('/api/kassa/ping')->assertUnauthorized();

        $this->assertSame(1, Token::count());
        $this->login($this->seller, '2846')->assertOk(); // новый вход убирает просроченные
        $this->assertSame(1, Token::count());
    }

    // --- права продавца ---------------------------------------------------------------------------------------

    public function test_seller_has_all_rights_until_the_owner_takes_them(): void
    {
        $p = $this->makeProduct(['stock' => 5]);
        $this->loginAs($this->seller, '2846');
        $this->getJson('/api/kassa/bootstrap')->assertOk()
            ->assertJsonPath('employee.rights', ['products' => true, 'audit' => true, 'costs' => true]);
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p))->assertOk();
        $this->postJson('/api/kassa/audits', ['counts' => [['product_id' => $p->id, 'actual' => 5]]])->assertCreated();

        $this->loginAs($this->owner, '5728');
        $this->editEmployee($this->seller, ['rights' => ['products' => false, 'audit' => false, 'costs' => true]])->assertOk()
            ->assertJsonPath('employee.rights.products', false);

        $this->loginAs($this->seller, '2846');
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p, ['sell_price' => 1]))->assertForbidden();
        $this->postJson('/api/kassa/products', $this->productForm($p, ['barcode' => '']))->assertForbidden();
        $this->postJson('/api/kassa/audits', ['counts' => [['product_id' => $p->id, 'actual' => 0]]])->assertForbidden();
        $this->postJson('/api/kassa/sales', ['items' => [['product_id' => $p->id, 'qty' => 1]], 'payment' => 'card'])->assertCreated();
        $this->assertSame(25000, $p->fresh()->sell_price);

        // правка без поля rights (старая версия приложения) права не сбрасывает
        $this->loginAs($this->owner, '5728');
        $this->editEmployee($this->seller, [])->assertOk()->assertJsonPath('employee.rights.products', false);
        $this->editEmployee($this->seller, ['rights' => ['root' => true]])->assertUnprocessable();
    }

    public function test_purchase_prices_and_profit_never_reach_a_seller_without_the_right(): void
    {
        // закупка 13577 и прибыль 36423 со штуки: любое число, кратное им, выдаёт закупочную цену
        $p = $this->oldProduct(40, ['name' => 'Наушники', 'buy_price' => 13577, 'sell_price' => 50000, 'stock' => 7, 'min_stock' => 9]);
        $this->oldProduct(90, ['name' => 'Залежался', 'buy_price' => 13577, 'sell_price' => 50000, 'stock' => 3]);
        $this->pastSale($p, 3, now()->toImmutable()->subDays(2));
        $this->loginAs($this->seller, '2846');
        $sale = $this->postJson('/api/kassa/sales', ['items' => [['product_id' => $p->id, 'qty' => 1]], 'payment' => 'card'])->json('sale.id');
        $income = $this->postJson('/api/kassa/incomes', ['items' => [['product_id' => $p->id, 'qty' => 1, 'cost' => 13577]]])->json('income.id');
        $audits = array_map(fn ($actual) => $this->postJson('/api/kassa/audits', ['counts' => [['product_id' => $p->id, 'actual' => $actual]]])->json('audit.id'), [5, 6]);

        $urls = ['bootstrap', 'products', "products/{$p->id}", 'dashboard', 'reports?period=today', 'reports?period=month', 'forecasts', 'journal',
            'sales', "sales/{$sale}", 'returns', 'incomes', "incomes/{$income}", 'audits', "audits/{$audits[0]}", "audits/{$audits[1]}", 'employees', "employees/{$this->seller->id}"];
        $leaks = function () use ($urls) {
            $keys = [];
            foreach ($urls as $u) {
                $data = $this->getJson("/api/kassa/{$u}")->assertOk()->json();
                array_walk_recursive($data, function ($v, $k) use (&$keys) {
                    if (is_int($v) && $v !== 0 && ($v % 13577 === 0 || $v % 36423 === 0) || $k === 'margin_pct' && $v !== null) {
                        $keys[$k] = true;
                    }
                });
            }
            ksort($keys);

            return array_keys($keys);
        };
        $this->assertSame([
            'buy_price', 'cost', 'dead_frozen', 'frozen', 'margin_pct', 'markup', 'order_sum', 'profit', 'shortage_sum', 'sum', 'surplus_sum', 'total',
        ], $leaks()); // с правом всё это видно — значит, проверка ниже что-то проверяет

        $this->seller->update(['can_costs' => false]);
        $this->assertSame([], $leaks());

        // цену закупки такой продавец не меняет: правка товара её сохраняет, приход идёт по текущей
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p, ['name' => 'Наушники TWS', 'buy_price' => 1]))->assertOk()
            ->assertJsonPath('product.name', 'Наушники TWS')->assertJsonPath('product.buy_price', null);
        $this->postJson('/api/kassa/incomes', ['items' => [['product_id' => $p->id, 'qty' => 2, 'cost' => 1]]])->assertCreated()
            ->assertJsonPath('income.total', null)->assertJsonPath('income.items.0.cost', null)->assertJsonPath('income.items.0.sum', null);
        $this->assertSame(13577, $p->fresh()->buy_price);
        $this->assertSame(2 * 13577, Income::orderByDesc('id')->first()->total);
        // розничные суммы остаются
        $this->getJson('/api/kassa/reports?period=today')->assertJsonPath('summary.revenue', 50000)->assertJsonPath('summary.profit', null);
    }

    public function test_colleagues_phones_are_visible_only_to_the_owner(): void
    {
        $this->loginAs($this->seller, '2846');
        foreach (['bootstrap', 'employees', "employees/{$this->owner->id}"] as $url) {
            $body = $this->getJson("/api/kassa/{$url}")->assertOk()->getContent();
            $this->assertStringNotContainsString('912-45-67', $body);
            $this->assertStringNotContainsString('login_blocked', $body);
        }
        $this->getJson('/api/kassa/bootstrap')->assertJsonPath('employee.phone', '+998 93 541-20-18'); // свой телефон виден

        $this->loginAs($this->owner, '5728');
        $this->assertStringContainsString('541-20-18', $this->getJson('/api/kassa/employees')->getContent());
    }

    // --- журнал изменений товаров ------------------------------------------------------------------------------

    public function test_price_changes_and_deletions_stay_in_the_owners_journal(): void
    {
        $p = $this->makeProduct(['name' => 'AirPods Pro', 'sell_price' => 2500000, 'stock' => 5]);
        $this->loginAs($this->seller, '2846');
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p))->assertOk(); // ничего не изменилось — записи нет
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p, ['sell_price' => 1]))->assertOk();
        $this->postJson('/api/kassa/sales', ['items' => [['product_id' => $p->id, 'qty' => 1]], 'payment' => 'cash'])->assertCreated()
            ->assertJsonPath('sale.total', 1);
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p))->assertOk();

        // продавец этих записей не видит
        $this->getJson('/api/kassa/journal')->assertOk()->assertJsonPath('total', 1)->assertJsonMissingPath('counts.chg');
        $this->getJson('/api/kassa/journal?type=chg')->assertUnprocessable();

        $this->loginAs($this->owner, '5728');
        $this->getJson('/api/kassa/journal')->assertOk()->assertJsonPath('total', 3);
        $this->getJson('/api/kassa/journal?type=chg&q=airpods')->assertOk()
            ->assertJsonPath('total', 2)
            ->assertJsonPath('entries.0.changes', ['sell_price' => [1, 2500000]])
            ->assertJsonPath('entries.1.changes', ['sell_price' => [2500000, 1]])
            ->assertJsonPath('entries.1.employee', 'Азиз')
            ->assertJsonPath('entries.1.name', 'AirPods Pro');

        $this->deleteJson("/api/kassa/products/{$p->id}")->assertOk();
        $this->getJson('/api/kassa/journal?type=chg')->assertOk()
            ->assertJsonPath('entries.0.action', 'delete')
            ->assertJsonPath('entries.0.changes.sell_price', [2500000, null])
            ->assertJsonPath('entries.0.changes.stock', [4, null]);
    }

    public function test_change_log_cannot_be_edited(): void
    {
        $p = $this->makeProduct();
        $this->loginAs($this->owner, '5728');
        $this->putJson("/api/kassa/products/{$p->id}", $this->productForm($p, ['sell_price' => 30000]))->assertOk();

        $entry = ProductChange::firstOrFail();
        $this->assertFalse($entry->update(['name' => 'Другой товар']));
        $this->assertFalse($entry->delete());
        $this->assertSame($p->name, ProductChange::firstOrFail()->name);
    }
}
