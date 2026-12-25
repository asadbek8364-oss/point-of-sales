<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\PaymentSetting;
use App\Models\Transaction;
use App\Models\TransactionTender;
use App\Services\TransactionTenderService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

class PaymentWebhookController extends Controller
{
    /**
     * Handle Midtrans notification webhook
     * URL: POST /api/webhooks/midtrans
     */
    public function midtrans(Request $request)
    {
        try {
            $orderId = $request->input('order_id');
            if (! is_string($orderId) || $orderId === '') {
                return $this->invalidPayload();
            }
            $transaction = Transaction::where('invoice', $this->baseInvoice($orderId))->with('warehouse.outlet')->first();
            $paymentSetting = PaymentSetting::forOutlet($transaction?->warehouse?->outlet);

            if (! $paymentSetting || ! $paymentSetting->midtrans_enabled) {
                return response()->json(['status' => 'error', 'message' => 'Midtrans not configured'], 400);
            }

            // Get notification data
            $statusCode = $request->input('status_code');
            $grossAmount = $request->input('gross_amount');
            $serverKey = $paymentSetting->resolvedSecret('midtrans_server_key');

            // Without a key the signature is a plain hash of public fields: anyone could "sign" it.
            if (blank($serverKey)) {
                Log::warning('Midtrans Webhook: Server key is not configured.', [
                    'provider' => 'midtrans',
                    'order_id' => $orderId,
                    'verification_result' => 'misconfigured',
                    'error_category' => 'missing_server_key',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Midtrans server key is not configured'], 400);
            }

            // Verify signature
            $signatureKey = $request->input('signature_key');
            $expectedSignature = hash('sha512', $orderId.$statusCode.$grossAmount.$serverKey);

            if (! is_string($signatureKey) || ! hash_equals($expectedSignature, $signatureKey)) {
                Log::warning('Midtrans Webhook: Invalid signature', [
                    'provider' => 'midtrans',
                    'order_id' => $orderId,
                    'verification_result' => 'invalid',
                    'error_category' => 'invalid_signature',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Invalid signature'], 403);
            }

            if (! $transaction) {
                Log::warning('Midtrans Webhook: Transaction not found', [
                    'provider' => 'midtrans',
                    'order_id' => $orderId,
                    'verification_result' => 'valid',
                    'error_category' => 'transaction_not_found',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Transaction not found'], 404);
            }

            $transactionStatus = $request->input('transaction_status');
            if (! is_string($transactionStatus)) {
                return $this->invalidPayload();
            }

            return $this->applyStatus(
                provider: TransactionTender::METHOD_MIDTRANS,
                transactionId: $transaction->id,
                orderId: $orderId,
                status: $this->mapMidtransStatus($transactionStatus, $request->input('fraud_status')),
                paymentId: $request->input('transaction_id'),
                paidAmount: (float) $grossAmount,
            );
        } catch (\Throwable $e) {
            Log::error('Midtrans Webhook Error', [
                'provider' => 'midtrans',
                'order_id' => $request->input('order_id'),
                'verification_result' => 'unknown',
                'error_category' => 'exception',
                'message' => $e->getMessage(),
            ]);

            return response()->json(['status' => 'error', 'message' => 'Webhook processing failed'], 500);
        }
    }

    /**
     * Handle Xendit notification webhook
     * URL: POST /api/webhooks/xendit
     */
    public function xendit(Request $request)
    {
        try {
            $externalId = $request->input('external_id');
            if (! is_string($externalId) || $externalId === '') {
                return $this->invalidPayload();
            }
            $transaction = Transaction::where('invoice', $this->baseInvoice($externalId))->with('warehouse.outlet')->first();
            $paymentSetting = PaymentSetting::forOutlet($transaction?->warehouse?->outlet);

            if (! $paymentSetting || ! $paymentSetting->xendit_enabled) {
                return response()->json(['status' => 'error', 'message' => 'Xendit not configured'], 400);
            }

            $callbackToken = $request->header('X-CALLBACK-TOKEN');
            $expectedToken = $paymentSetting->resolvedSecret('xendit_callback_token');

            if (blank($expectedToken)) {
                Log::warning('Xendit Webhook: Callback token is not configured.', [
                    'provider' => 'xendit',
                    'external_id' => $request->input('external_id'),
                    'verification_result' => 'misconfigured',
                    'error_category' => 'missing_callback_token',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Xendit callback token is not configured'], 400);
            }

            if (! is_string($callbackToken) || ! hash_equals($expectedToken, $callbackToken)) {
                Log::warning('Xendit Webhook: Invalid callback token', [
                    'provider' => 'xendit',
                    'external_id' => $request->input('external_id'),
                    'verification_result' => 'invalid',
                    'error_category' => 'invalid_callback_token',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Invalid callback token'], 403);
            }

            $status = $request->input('status');
            $paymentId = $request->input('id');

            if (! is_string($status) || blank($status) || ! is_string($paymentId) || blank($paymentId)) {
                return $this->invalidPayload();
            }

            if (! $transaction) {
                Log::warning('Xendit Webhook: Transaction not found', [
                    'provider' => 'xendit',
                    'external_id' => $externalId,
                    'verification_result' => 'valid',
                    'error_category' => 'transaction_not_found',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Transaction not found'], 404);
            }

            // Invoice callbacks carry both the invoiced and the actually paid amount.
            $paidAmount = $request->input('paid_amount') ?? $request->input('amount');

            return $this->applyStatus(
                provider: TransactionTender::METHOD_XENDIT,
                transactionId: $transaction->id,
                orderId: $externalId,
                status: $this->mapXenditStatus($status),
                paymentId: $paymentId,
                paidAmount: $paidAmount === null ? null : (float) $paidAmount,
            );
        } catch (\Throwable $e) {
            Log::error('Xendit Webhook Error', [
                'provider' => 'xendit',
                'external_id' => $request->input('external_id'),
                'verification_result' => 'unknown',
                'error_category' => 'exception',
                'message' => $e->getMessage(),
            ]);

            return response()->json(['status' => 'error', 'message' => 'Webhook processing failed'], 500);
        }
    }

    /**
     * Store a verified provider status. The transaction row is locked, so a repeated webhook and the
     * expiry command (which returns stock) cannot act on the same transaction at the same time.
     */
    private function applyStatus(string $provider, int $transactionId, string $orderId, string $status, ?string $paymentId, ?float $paidAmount): JsonResponse
    {
        return DB::transaction(function () use ($provider, $transactionId, $orderId, $status, $paymentId, $paidAmount) {
            $label = ucfirst($provider);
            $context = ['provider' => $provider, 'order_id' => $orderId];
            $transaction = Transaction::lockForUpdate()->findOrFail($transactionId);

            // Idempotency guard: ignore late/duplicate webhooks for terminal transactions
            if (in_array($transaction->payment_status, ['paid', 'failed'], true)) {
                Log::info("{$label} Webhook: Transaction already terminal, ignoring", $context + ['payment_status' => $transaction->payment_status]);

                return response()->json(['status' => 'success']);
            }

            // Split payments: tender-level update when the order id targets one (invoice-{method})
            $tender = TransactionTender::where('transaction_id', $transaction->id)
                ->whereIn('method', [$provider, TransactionTender::METHOD_QRIS])
                ->get()
                ->first(fn (TransactionTender $t) => $orderId === $t->order_reference);

            $expected = (int) ($tender?->amount ?? $transaction->grand_total);
            if ($status === 'paid' && $paidAmount !== null && $paidAmount < $expected) {
                Log::warning("{$label} Webhook: Paid amount is less than expected", $context + [
                    'paid_amount' => $paidAmount,
                    'expected_amount' => $expected,
                    'error_category' => 'amount_mismatch',
                ]);

                return response()->json(['status' => 'error', 'message' => 'Amount mismatch'], 422);
            }

            if ($tender) {
                $tender->update([
                    'payment_status' => $status,
                    'payment_reference' => $paymentId ?: $tender->payment_reference,
                    'paid_at' => $status === 'paid' ? now() : $tender->paid_at,
                ]);
                $transaction->update(['payment_status' => app(TransactionTenderService::class)->aggregateStatus(
                    $transaction->tenders()->get()->map(fn (TransactionTender $t) => ['method' => $t->method, 'payment_status' => $t->payment_status])->all()
                )]);
            } else {
                $transaction->update([
                    'payment_status' => $status,
                    'payment_reference' => $paymentId ?: $transaction->payment_reference,
                ]);
            }

            Log::info("{$label} Webhook: Transaction updated", $context + [
                'payment_reference' => $paymentId,
                'normalized_status' => $status,
                'verification_result' => 'valid',
            ]);

            return response()->json(['status' => 'success']);
        });
    }

    private function invalidPayload(): JsonResponse
    {
        return response()->json(['status' => 'error', 'message' => 'Invalid payload'], 422);
    }

    /**
     * Map Midtrans transaction status to our payment status
     */
    private function mapMidtransStatus(string $transactionStatus, ?string $fraudStatus = null): string
    {
        // Handle fraud status first
        if ($fraudStatus === 'challenge' || $fraudStatus === 'deny') {
            return 'failed';
        }

        return match ($transactionStatus) {
            'capture', 'settlement' => 'paid',
            'pending' => 'pending',
            'deny', 'cancel', 'expire' => 'failed',
            default => 'pending',
        };
    }

    /**
     * Map Xendit invoice status to our payment status
     */
    private function mapXenditStatus(string $status): string
    {
        return match (strtoupper($status)) {
            'PAID', 'SETTLED' => 'paid',
            'PENDING' => 'pending',
            'EXPIRED', 'FAILED' => 'failed',
            default => 'pending',
        };
    }

    private function baseInvoice(string $providerId): string
    {
        foreach (TransactionTenderService::GATEWAY_METHODS as $method) {
            $suffix = '-'.$method;
            if (str_ends_with($providerId, $suffix)) {
                return substr($providerId, 0, -strlen($suffix));
            }
        }

        return $providerId;
    }
}
