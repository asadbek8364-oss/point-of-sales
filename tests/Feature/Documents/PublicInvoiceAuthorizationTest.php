<?php

namespace Tests\Feature\Documents;

use App\Models\Category;
use App\Models\Product;
use App\Models\Setting;
use App\Models\Transaction;
use App\Models\User;
use App\Models\Warehouse;
use App\Services\CashierShiftService;
use Barryvdh\DomPDF\Facade\Pdf;
use Barryvdh\DomPDF\PDF as PdfDocument;
use Database\Seeders\PermissionSeeder;
use Database\Seeders\RoleSeeder;
use Database\Seeders\UserSeeder;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Storage;
use Mockery;
use Tests\TestCase;

class PublicInvoiceAuthorizationTest extends TestCase
{
    use RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();

        $this->seed([PermissionSeeder::class, RoleSeeder::class, UserSeeder::class]);

        $cashier = User::where('email', 'cashier@gmail.com')->first();
        $cashier->markEmailAsVerified();

        $this->actingAs($cashier);

        $category = Category::create([
            'name' => 'Kategori Test',
            'image' => 'categories/test.jpg',
            'description' => 'Kategori untuk test',
        ]);

        $warehouse = Warehouse::create([
            'code' => 'PUSAT',
            'name' => 'Gudang Pusat',
            'type' => 'main',
            'is_active' => true,
            'sort_order' => 0,
        ]);

        $product = Product::create([
            'title' => 'Produk Test',
            'sku' => 'SKU-INV-'.uniqid(),
            'buy_price' => 5000,
            'sell_price' => 10000,
            'stock' => 100,
            'image' => 'products/test.jpg',
            'barcode' => 'BC-INV-'.uniqid(),
            'description' => 'Deskripsi produk test',
            'tax_rate' => 0,
            'category_id' => $category->id,
        ]);
        $warehouse->products()->attach($product->id, ['stock' => 100]);

        app(CashierShiftService::class)->openShift($cashier, $cashier, 0, null, $warehouse->id);

        $this->post(route('transactions.addToCart'), [
            'product_id' => $product->id,
            'sell_price' => 10000,
            'qty' => 1,
        ]);

        $this->post(route('transactions.store'), [
            'payment_method' => 'cash',
            'cash' => 10000,
        ])->assertSessionHasNoErrors();

        $this->transaction = Transaction::latest('id')->first();
        $this->assertNotNull($this->transaction->access_token);
    }

    public function test_public_invoice_requires_valid_access_token(): void
    {
        $this->get(route('transactions.public', [
            'invoice' => $this->transaction->invoice,
            'token' => $this->transaction->access_token,
        ]))->assertOk();
    }

    public function test_public_invoice_rejects_missing_token(): void
    {
        $this->get(route('transactions.public', $this->transaction->invoice))
            ->assertNotFound();
    }

    public function test_public_invoice_rejects_wrong_token(): void
    {
        $this->get(route('transactions.public', [
            'invoice' => $this->transaction->invoice,
            'token' => 'wrong-token',
        ]))->assertNotFound();
    }

    public function test_transaction_without_a_token_is_never_public(): void
    {
        DB::table('transactions')->where('id', $this->transaction->id)->update(['access_token' => null]);

        foreach ([[], ['token' => ''], ['token' => ['x']]] as $query) {
            $link = ['invoice' => $this->transaction->invoice] + $query;
            $this->get(route('transactions.public', $link))->assertNotFound();
            $this->get(route('portal.transaction', $link))->assertNotFound();
        }
    }

    public function test_old_transactions_get_their_own_token(): void
    {
        DB::table('transactions')->where('id', $this->transaction->id)->update(['access_token' => null]);

        (require database_path('migrations/2026_12_25_000003_backfill_transaction_access_tokens.php'))->up();

        $token = $this->transaction->fresh()->access_token;
        $this->assertNotEmpty($token);
        $this->get(route('portal.transaction', ['invoice' => $this->transaction->invoice, 'token' => $token]))->assertOk();
    }

    public function test_logo_on_the_invoice_is_read_only_from_public_uploads(): void
    {
        $public = storage_path('framework/testing/public-'.uniqid());
        $uploaded = 'store/test-logo-'.uniqid().'.png';
        File::makeDirectory($public, recursive: true);
        symlink(storage_path('app/public'), $public.'/storage');
        Storage::disk('public')->put($uploaded, 'logo-bytes');
        $this->app->usePublicPath($public);
        $this->withoutExceptionHandling();

        $logo = null;
        $pdf = Mockery::mock(PdfDocument::class, ['stream' => response('pdf')]);
        $pdf->shouldReceive('setPaper')->andReturnSelf();
        Pdf::shouldReceive('loadView')->twice()->andReturnUsing(function ($view, $data) use (&$logo, $pdf) {
            $logo = $data['store']['logo_data'];

            return $pdf;
        });
        $invoice = route('transactions.public', [
            'invoice' => $this->transaction->invoice,
            'token' => $this->transaction->access_token,
        ]);

        try {
            Setting::set('store_logo', $uploaded, 'Logo toko');
            $this->get($invoice)->assertOk();
            $this->assertSame('data:image/png;base64,'.base64_encode('logo-bytes'), $logo);

            $escape = '/storage/../../../composer.json';
            $this->assertFileExists($public.$escape);
            Setting::set('store_logo', $escape, 'Logo toko');
            $this->get($invoice)->assertOk();
            $this->assertNull($logo);
        } finally {
            Storage::disk('public')->delete($uploaded);
            unlink($public.'/storage');
            File::deleteDirectory($public);
        }
    }

    public function test_public_invoice_rejects_unknown_invoice(): void
    {
        $this->get(route('transactions.public', [
            'invoice' => 'INV-NOT-EXIST',
            'token' => $this->transaction->access_token,
        ]))->assertNotFound();
    }
}
