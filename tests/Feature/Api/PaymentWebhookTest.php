<?php

namespace Tests\Feature\Api;

use App\Models\PaymentSetting;
use App\Models\Transaction;
use App\Models\TransactionTender;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Schema;
use Illuminate\Testing\TestResponse;
use Tests\TestCase;

class PaymentWebhookTest extends TestCase
{
    use RefreshDatabase;

    public function test_midtrans_webhook_updates_transaction_status_when_signature_is_valid(): void
    {
        PaymentSetting::create([
            'default_gateway' => 'midtrans',
            'midtrans_enabled' => true,
            'midtrans_server_key' => 'server-key',
            'midtrans_client_key' => 'client-key',
        ]);

        $transaction = $this->createPendingTransaction('midtrans');

        $payload = [
            'order_id' => $transaction->invoice,
            'status_code' => '200',
            'gross_amount' => (string) (int) $transaction->grand_total,
            'transaction_status' => 'settlement',
            'transaction_id' => 'midtrans-tx-001',
        ];
        $payload['signature_key'] = hash(
            'sha512',
            $payload['order_id'].$payload['status_code'].$payload['gross_amount'].'server-key'
        );

        $response = $this->postJson(route('webhooks.midtrans'), $payload);

        $response->assertOk()->assertJson(['status' => 'success']);
        $transaction->refresh();

        $this->assertSame('paid', $transaction->payment_status);
        $this->assertSame('midtrans-tx-001', $transaction->payment_reference);
    }

    public function test_midtrans_webhook_rejects_invalid_signature(): void
    {
        Log::spy();

        PaymentSetting::create([
            'default_gateway' => 'midtrans',
            'midtrans_enabled' => true,
            'midtrans_server_key' => 'server-key',
            'midtrans_client_key' => 'client-key',
        ]);

        $transaction = $this->createPendingTransaction('midtrans');

        $response = $this->postJson(route('webhooks.midtrans'), [
            'order_id' => $transaction->invoice,
            'status_code' => '200',
            'gross_amount' => (string) (int) $transaction->grand_total,
            'transaction_status' => 'settlement',
            'transaction_id' => 'midtrans-tx-001',
            'signature_key' => 'invalid-signature',
        ]);

        $response->assertForbidden();
        $this->assertSame('pending', $transaction->fresh()->payment_status);
        Log::shouldNotHaveReceived('info', function ($message) {
            return $message === 'Midtrans Webhook Received';
        });
        Log::shouldHaveReceived('warning', function ($message, $context = []) {
            return $message === 'Midtrans Webhook: Invalid signature'
                && ! array_key_exists('received', $context)
                && ! array_key_exists('expected', $context)
                && ($context['verification_result'] ?? null) === 'invalid';
        });
    }

    public function test_xendit_webhook_updates_transaction_status_when_token_is_valid(): void
    {
        PaymentSetting::create([
            'default_gateway' => 'xendit',
            'xendit_enabled' => true,
            'xendit_secret_key' => 'xendit-secret',
            'xendit_public_key' => 'xendit-public',
            'xendit_callback_token' => 'callback-token',
        ]);

        $transaction = $this->createPendingTransaction('xendit');

        $response = $this->withHeader('X-CALLBACK-TOKEN', 'callback-token')
            ->postJson(route('webhooks.xendit'), [
                'external_id' => $transaction->invoice,
                'status' => 'PAID',
                'id' => 'xendit-invoice-001',
            ]);

        $response->assertOk()->assertJson(['status' => 'success']);
        $transaction->refresh();

        $this->assertSame('paid', $transaction->payment_status);
        $this->assertSame('xendit-invoice-001', $transaction->payment_reference);
    }

    public function test_xendit_webhook_rejects_invalid_callback_token(): void
    {
        Log::spy();

        PaymentSetting::create([
            'default_gateway' => 'xendit',
            'xendit_enabled' => true,
            'xendit_secret_key' => 'xendit-secret',
            'xendit_public_key' => 'xendit-public',
            'xendit_callback_token' => 'callback-token',
        ]);

        $transaction = $this->createPendingTransaction('xendit');

        $response = $this->withHeader('X-CALLBACK-TOKEN', 'wrong-token')
            ->postJson(route('webhooks.xendit'), [
                'external_id' => $transaction->invoice,
                'status' => 'PAID',
                'id' => 'xendit-invoice-001',
            ]);

        $response->assertForbidden();
        $this->assertSame('pending', $transaction->fresh()->payment_status);
        Log::shouldNotHaveReceived('info', function ($message) {
            return $message === 'Xendit Webhook Received';
        });
        Log::shouldHaveReceived('warning', function ($message, $context = []) {
            return $message === 'Xendit Webhook: Invalid callback token'
                && ! array_key_exists('token', $context)
                && ($context['verification_result'] ?? null) === 'invalid';
        });
    }

    public function test_midtrans_webhook_updates_only_matching_split_tender(): void
    {
        PaymentSetting::create([
            'default_gateway' => 'midtrans',
            'midtrans_enabled' => true,
            'midtrans_server_key' => 'server-key',
            'midtrans_client_key' => 'client-key',
        ]);

        $transaction = $this->createPendingTransaction('split');
        $transaction->tenders()->createMany([
            ['method' => TransactionTender::METHOD_CASH, 'amount' => 50000, 'cash_received' => 50000, 'payment_status' => 'paid'],
            ['method' => TransactionTender::METHOD_QRIS, 'amount' => 50000, 'payment_status' => 'pending'],
        ]);
        $orderId = $transaction->invoice.'-qris';
        $payload = [
            'order_id' => $orderId,
            'status_code' => '200',
            'gross_amount' => '50000',
            'transaction_status' => 'settlement',
            'transaction_id' => 'split-midtrans-001',
        ];
        $payload['signature_key'] = hash('sha512', $orderId.'20050000server-key');

        $this->postJson(route('webhooks.midtrans'), $payload)->assertOk();

        $this->assertSame('paid', $transaction->fresh()->payment_status);
        $this->assertSame('paid', $transaction->tenders()->where('method', 'qris')->value('payment_status'));
        $this->assertSame('split-midtrans-001', $transaction->tenders()->where('method', 'qris')->value('payment_reference'));
    }

    public function test_midtrans_payment_below_the_total_does_not_close_the_sale(): void
    {
        $this->enableMidtrans();
        $transaction = $this->createPendingTransaction('midtrans');

        $this->midtransWebhook($transaction->invoice, '149999.00')->assertStatus(422)->assertJson(['message' => 'Amount mismatch']);
        $this->assertSame('pending', $transaction->fresh()->payment_status);

        // The full amount arrives later: the sale is still open for it.
        $this->midtransWebhook($transaction->invoice, '150000.00')->assertOk();
        $this->assertSame('paid', $transaction->fresh()->payment_status);
    }

    public function test_part_of_a_split_payment_cannot_mark_the_whole_sale_as_paid(): void
    {
        $this->enableMidtrans();
        $transaction = $this->createPendingTransaction('split');
        $transaction->tenders()->createMany([
            ['method' => TransactionTender::METHOD_BANK_TRANSFER, 'amount' => 100000, 'payment_status' => 'pending'],
            ['method' => TransactionTender::METHOD_QRIS, 'amount' => 50000, 'payment_status' => 'pending'],
        ]);

        $this->midtransWebhook($transaction->invoice, '50000.00')->assertStatus(422);
        $this->assertSame('pending', $transaction->fresh()->payment_status);

        $this->midtransWebhook($transaction->invoice.'-qris', '49999.00')->assertStatus(422);
        $this->assertSame('pending', $transaction->tenders()->where('method', 'qris')->value('payment_status'));
    }

    public function test_xendit_payment_below_the_total_does_not_close_the_sale(): void
    {
        $this->enableXendit();
        $transaction = $this->createPendingTransaction('xendit');
        $payload = ['external_id' => $transaction->invoice, 'status' => 'PAID', 'id' => 'xendit-invoice-001', 'amount' => 150000];

        $this->xenditWebhook($payload + ['paid_amount' => 1000])->assertStatus(422)->assertJson(['message' => 'Amount mismatch']);
        $this->assertSame('pending', $transaction->fresh()->payment_status);

        $this->xenditWebhook($payload + ['paid_amount' => 150000])->assertOk();
        $this->assertSame('paid', $transaction->fresh()->payment_status);
    }

    public function test_late_webhook_does_not_reopen_a_closed_sale(): void
    {
        $this->enableMidtrans();
        $transaction = $this->createPendingTransaction('midtrans');
        $transaction->update(['payment_status' => 'failed']);

        $this->midtransWebhook($transaction->invoice, '150000.00')->assertOk();
        $this->assertSame('failed', $transaction->fresh()->payment_status);
    }

    public function test_webhooks_reject_a_missing_or_malformed_order_id(): void
    {
        $this->enableMidtrans();
        $this->enableXendit();

        foreach ([[], ['order_id' => ['x']], ['order_id' => '']] as $payload) {
            $this->postJson(route('webhooks.midtrans'), $payload)->assertStatus(422)->assertExactJson(['status' => 'error', 'message' => 'Invalid payload']);
        }
        foreach ([[], ['external_id' => ['x']], ['external_id' => 'INV-1', 'status' => ['PAID'], 'id' => 'x']] as $payload) {
            $this->xenditWebhook($payload)->assertStatus(422)->assertExactJson(['status' => 'error', 'message' => 'Invalid payload']);
        }
    }

    public function test_midtrans_webhook_is_refused_while_the_server_key_is_missing(): void
    {
        PaymentSetting::create(['default_gateway' => 'midtrans', 'midtrans_enabled' => true]);
        $transaction = $this->createPendingTransaction('midtrans');

        $this->midtransWebhook($transaction->invoice, '150000.00', key: '')->assertStatus(400);
        $this->assertSame('pending', $transaction->fresh()->payment_status);
    }

    public function test_webhook_failures_do_not_expose_internal_errors(): void
    {
        $this->enableMidtrans();
        $this->enableXendit();
        Schema::drop('transaction_tenders');
        $transaction = $this->createPendingTransaction('midtrans');

        $this->midtransWebhook($transaction->invoice, '150000.00')
            ->assertStatus(500)->assertExactJson(['status' => 'error', 'message' => 'Webhook processing failed']);
        $this->xenditWebhook(['external_id' => $transaction->invoice, 'status' => 'PAID', 'id' => 'x'])
            ->assertStatus(500)->assertExactJson(['status' => 'error', 'message' => 'Webhook processing failed']);
        $this->assertSame('pending', $transaction->fresh()->payment_status);
    }

    private function enableMidtrans(): void
    {
        PaymentSetting::updateOrCreate([], [
            'default_gateway' => 'midtrans',
            'midtrans_enabled' => true,
            'midtrans_server_key' => 'server-key',
            'midtrans_client_key' => 'client-key',
        ]);
    }

    private function enableXendit(): void
    {
        PaymentSetting::updateOrCreate([], [
            'default_gateway' => 'xendit',
            'xendit_enabled' => true,
            'xendit_secret_key' => 'xendit-secret',
            'xendit_public_key' => 'xendit-public',
            'xendit_callback_token' => 'callback-token',
        ]);
    }

    private function midtransWebhook(string $orderId, string $amount, string $key = 'server-key'): TestResponse
    {
        return $this->postJson(route('webhooks.midtrans'), [
            'order_id' => $orderId,
            'status_code' => '200',
            'gross_amount' => $amount,
            'transaction_status' => 'settlement',
            'transaction_id' => 'midtrans-tx-001',
            'signature_key' => hash('sha512', $orderId.'200'.$amount.$key),
        ]);
    }

    private function xenditWebhook(array $payload): TestResponse
    {
        return $this->withHeader('X-CALLBACK-TOKEN', 'callback-token')->postJson(route('webhooks.xendit'), $payload);
    }

    private function createPendingTransaction(string $paymentMethod): Transaction
    {
        return Transaction::create([
            'cashier_id' => User::factory()->create()->id,
            'invoice' => 'TRX-WEBHOOK-'.strtoupper($paymentMethod),
            'cash' => 0,
            'change' => 0,
            'discount' => 0,
            'shipping_cost' => 0,
            'grand_total' => 150000,
            'payment_method' => $paymentMethod,
            'payment_status' => 'pending',
        ]);
    }
}
