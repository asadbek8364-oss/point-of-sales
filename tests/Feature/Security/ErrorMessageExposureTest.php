<?php

namespace Tests\Feature\Security;

use App\Models\Category;
use App\Models\Product;
use App\Models\User;
use App\Models\Warehouse;
use App\Services\CashierShiftService;
use App\Services\UnitConversionService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\Str;
use Laravel\Sanctum\Sanctum;
use RuntimeException;
use Tests\TestCase;

/** The text of an internal error (SQL, paths, class names) goes to the log and never to the client. */
class ErrorMessageExposureTest extends TestCase
{
    use RefreshDatabase;

    private const SECRET = 'SQLSTATE[HY000]: no such table: secrets (/var/www/app/Services/Secret.php)';

    protected function setUp(): void
    {
        parent::setUp();

        Route::get('/api/test-crash', fn () => throw new RuntimeException(self::SECRET));
        Route::get('/api/test-missing', fn () => User::findOrFail(999));
        Route::get('/api/test-refused', fn () => abort(409, 'Чек уже проведён'));
    }

    public function test_internal_errors_answer_without_details(): void
    {
        config(['app.debug' => false]);

        $this->getJson('/api/test-crash')->assertStatus(500)->assertExactJson(['message' => 'Internal Server Error']);
        $this->getJson('/api/test-missing')->assertNotFound()->assertExactJson(['message' => 'Not Found']);
    }

    public function test_messages_written_for_people_are_kept(): void
    {
        config(['app.debug' => false]);

        $this->getJson('/api/test-refused')->assertConflict()->assertExactJson(['message' => 'Чек уже проведён']);
    }

    public function test_debug_mode_still_shows_the_reason_to_the_developer(): void
    {
        config(['app.debug' => true]);

        $this->getJson('/api/test-crash')->assertStatus(500)->assertJsonPath('message', self::SECRET);
    }

    public function test_offline_sync_of_the_pos_api_hides_internal_errors(): void
    {
        $cashier = User::factory()->create();
        $warehouse = Warehouse::create(['code' => 'WH-ERR', 'name' => 'Gudang', 'status' => 'active']);
        $product = Product::create([
            'title' => 'Produk', 'barcode' => 'ERR-1', 'sku' => 'ERR-1', 'image' => '', 'description' => '',
            'buy_price' => 5000, 'sell_price' => 10000, 'stock' => 5, 'tax_rate' => 0,
            'category_id' => Category::create(['name' => 'K', 'image' => '', 'description' => ''])->id,
        ]);
        $product->warehouses()->attach($warehouse->id, ['stock' => 5]);
        app(CashierShiftService::class)->openShift($cashier, $cashier, 0, null, $warehouse->id);
        $this->mock(UnitConversionService::class)->shouldReceive('getSellPrice')->andThrow(new RuntimeException(self::SECRET));
        Sanctum::actingAs($cashier, ['*']);

        $answer = $this->postJson(route('api.pos.transactions.sync'), ['transactions' => [[
            'client_uuid' => (string) Str::uuid(), 'payment_method' => 'cash', 'cash' => 10000,
            'items' => [['product_id' => $product->id, 'qty' => 1]],
        ]]]);

        $this->assertStringNotContainsString('SQLSTATE', $answer->getContent());
        $this->assertStringContainsString('terjadi kesalahan di server', $answer->getContent());
    }
}
