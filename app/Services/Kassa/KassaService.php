<?php

namespace App\Services\Kassa;

use App\Models\Kassa\Audit;
use App\Models\Kassa\AuditItem;
use App\Models\Kassa\Employee;
use App\Models\Kassa\Income;
use App\Models\Kassa\IncomeItem;
use App\Models\Kassa\Product;
use App\Models\Kassa\ProductChange;
use App\Models\Kassa\Refund;
use App\Models\Kassa\RefundItem;
use App\Models\Kassa\Sale;
use App\Models\Kassa\SaleItem;
use App\Models\Kassa\Store;
use App\Support\Kassa\Ean13;
use Carbon\CarbonImmutable;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\ValidationException;

/**
 * Все операции, которые меняют остатки и деньги. Каждая выполняется в одной транзакции:
 * строка магазина блокируется (нумерация документов), строки товаров — lockForUpdate.
 * Цены и суммы берутся только с сервера: клиент присылает лишь товары и количество.
 */
class KassaService
{
    /** Офлайн-чек старше этого срока считается пробитым с неверными часами. */
    public const OFFLINE_MAX_AGE_DAYS = 30;

    /** Предел остатка одного товара — такой же, как у начального остатка и пересчёта. */
    public const MAX_STOCK = 1_000_000;

    /** Предел суммы документа, сум: числа больше теряют точность в браузере. */
    public const MAX_TOTAL = 10_000_000_000_000;

    /**
     * Продажа: проверяет остатки, считает сумму по розничным ценам из базы, сдачу, списывает товар.
     *
     * @param  array<int, array{product_id:int, qty:int}>  $lines
     * @return array{0: Sale, 1: Collection<int, Product>, 2: bool} [чек, изменённые товары, это повтор запроса]
     */
    public function sell(Employee $by, array $lines, string $payment, ?string $customer, ?int $received, ?string $clientUuid = null): array
    {
        if ($clientUuid && ($existing = Sale::where('client_uuid', $clientUuid)->first())) {
            return [$existing, collect(), true];
        }

        $wanted = $this->sumBy($lines, 'product_id', 'qty');

        try {
            return DB::transaction(function () use ($by, $wanted, $payment, $customer, $received, $clientUuid) {
                $store = Store::locked();
                $products = Product::whereIn('id', array_keys($wanted))->lockForUpdate()->get()->keyBy('id');

                $total = $cost = 0;
                foreach ($wanted as $id => $qty) {
                    $p = $products->get($id) ?? $this->fail('items', 'Товар удалён из каталога — уберите его из чека');
                    if ($qty > $p->stock) {
                        $this->fail('items', "Недостаточно «{$p->name}»: на складе {$p->stock} шт");
                    }
                    $total = $this->addLine($total, $qty, $p->sell_price);
                    $cost = $this->addLine($cost, $qty, $p->buy_price);
                }

                $change = 0;
                if ($payment === 'cash') {
                    $received = $received ?: $total;
                    if ($received < $total) {
                        $this->fail('received', 'Получено меньше суммы чека');
                    }
                    $change = $received - $total;
                } else {
                    $received = null;
                }

                $sale = Sale::create([
                    'number' => $store->takeNumber('sale'),
                    'employee_id' => $by->id,
                    'customer' => $customer !== null && trim($customer) !== '' ? trim($customer) : null,
                    'payment' => $payment,
                    'total' => $total,
                    'cost_total' => $cost,
                    'received' => $received,
                    'change_amount' => $change,
                    'client_uuid' => $clientUuid,
                ]);

                foreach ($wanted as $id => $qty) {
                    $p = $products->get($id);
                    SaleItem::create([
                        'sale_id' => $sale->id,
                        'product_id' => $p->id,
                        'name' => $p->name,
                        'qty' => $qty,
                        'price' => $p->sell_price,
                        'cost' => $p->buy_price,
                    ]);
                    $p->stock -= $qty;
                    $p->save();
                }

                return [$sale, $products->values(), false];
            });
        } catch (UniqueConstraintViolationException $e) {
            // тот же чек пришёл дважды одновременно — отдаём уже сохранённый
            $existing = $clientUuid ? Sale::where('client_uuid', $clientUuid)->first() : null;
            if (! $existing) {
                throw $e;
            }

            return [$existing, collect(), true];
        }
    }

    /**
     * Чек, пробитый на устройстве без связи и пришедший позже из очереди.
     *
     * Правило конфликтов по остаткам: такой чек — свершившийся факт (товар у покупателя, деньги в кассе),
     * поэтому сервер не отклоняет его из-за остатков:
     *  - товар списывается, сколько есть, но остаток не уходит ниже нуля; недостающее количество
     *    записывается в позицию (shortage) — это расхождение, его закрывает инвентаризация;
     *  - цены, себестоимость и итог — по серверу, как у обычного чека; сумма с устройства хранится
     *    в client_total, чтобы расхождение было видно;
     *  - товар, удалённый из каталога, пока чек ждал отправки, записывается по ценам на момент удаления
     *    (их хранит ProductChange), без списания — вся строка в shortage;
     *  - товар, которого в этом магазине не было, — ошибка: чек отклоняется. Название и цену с устройства
     *    сервер не принимает, иначе продавец мог бы записать любую сумму на несуществующий товар;
     *  - время продажи — по часам устройства, если оно не в будущем и не старше OFFLINE_MAX_AGE_DAYS дней;
     *  - номер чека выдаётся при синхронизации; повтор того же client_uuid возвращает уже сохранённый чек.
     *
     * @param  array{client_uuid:string, sold_at:?string, payment:string, customer:?string, received:?int, client_total:?int, items:array<int, array{product_id:int, qty:int, name:?string}>}  $data
     * @return array{0: Sale, 1: Collection<int, Product>, 2: bool} [чек, изменённые товары, это повтор]
     */
    public function syncOffline(Employee $by, array $data): array
    {
        $uuid = $data['client_uuid'];
        if ($existing = Sale::where('client_uuid', $uuid)->first()) {
            return [$existing, collect(), true];
        }

        $lines = [];
        foreach ($data['items'] as $l) {
            $id = (int) $l['product_id'];
            $lines[$id] ??= ['qty' => 0, 'name' => trim((string) ($l['name'] ?? ''))];
            $lines[$id]['qty'] += (int) $l['qty'];
        }
        $soldAt = $this->offlineTime($data['sold_at'] ?? null);

        try {
            return DB::transaction(function () use ($by, $data, $lines, $soldAt, $uuid) {
                $store = Store::locked();
                $products = Product::whereIn('id', array_keys($lines))->lockForUpdate()->get()->keyBy('id');
                $deleted = ProductChange::where('action', 'delete')
                    ->whereIn('product_id', array_diff(array_keys($lines), $products->keys()->all()))->get()->keyBy('product_id');

                $rows = [];
                $total = $cost = 0;
                foreach ($lines as $id => $l) {
                    if ($p = $products->get($id)) {
                        $row = ['product_id' => $p->id, 'name' => $p->name, 'price' => $p->sell_price, 'cost' => $p->buy_price, 'shortage' => max(0, $l['qty'] - $p->stock)];
                    } elseif ($was = $deleted->get($id)) {
                        $row = ['product_id' => null, 'name' => $was->name, 'price' => $was->changes['sell_price'][0], 'cost' => $was->changes['buy_price'][0], 'shortage' => $l['qty']];
                    } else {
                        $this->fail('items', 'Не нашли товар '.($l['name'] !== '' ? "«{$l['name']}»" : "№{$id}").' в этом магазине. Чек не проведён — покажите его владельцу');
                    }
                    $rows[] = $row + ['qty' => $l['qty']];
                    $total = $this->addLine($total, $l['qty'], $row['price']);
                    $cost = $this->addLine($cost, $l['qty'], $row['cost']);
                }

                $received = null;
                $change = 0;
                if ($data['payment'] === 'cash') {
                    $received = (int) ($data['received'] ?? 0) ?: $total;
                    $change = max(0, $received - $total);
                }

                $sale = Sale::create([
                    'number' => $store->takeNumber('sale'),
                    'employee_id' => $by->id,
                    'customer' => isset($data['customer']) && trim($data['customer']) !== '' ? trim($data['customer']) : null,
                    'payment' => $data['payment'],
                    'total' => $total,
                    'cost_total' => $cost,
                    'received' => $received,
                    'change_amount' => $change,
                    'client_uuid' => $uuid,
                    'client_total' => isset($data['client_total']) ? (int) $data['client_total'] : null,
                    'synced_at' => now(),
                    'created_at' => $soldAt,
                ]);

                foreach ($rows as $row) {
                    SaleItem::create(['sale_id' => $sale->id] + $row);
                    if ($row['product_id'] && ($p = $products->get($row['product_id']))) {
                        $p->stock -= $row['qty'] - $row['shortage'];
                        $p->save();
                    }
                }

                return [$sale, $products->values(), false];
            });
        } catch (UniqueConstraintViolationException $e) {
            $existing = Sale::where('client_uuid', $uuid)->first();
            if (! $existing) {
                throw $e;
            }

            return [$existing, collect(), true];
        }
    }

    /** Время офлайн-продажи по часам устройства; явно неверное (будущее, старше месяца) заменяется временем сервера. */
    private function offlineTime(?string $value): CarbonImmutable
    {
        $now = CarbonImmutable::now(config('app.timezone'));
        try {
            $t = $value ? CarbonImmutable::parse($value)->setTimezone(config('app.timezone')) : $now;
        } catch (\Throwable) {
            return $now;
        }

        return $t > $now || $t < $now->subDays(self::OFFLINE_MAX_AGE_DAYS) ? $now : $t;
    }

    /**
     * Возврат по чеку: нельзя вернуть больше купленного за вычетом уже возвращённого.
     * Сумма считается по цене из чека, товар возвращается на склад.
     *
     * @param  array<int, array{sale_item_id:int, qty:int}>  $lines
     * @return array{0: Refund, 1: Collection<int, Product>}
     */
    public function refund(Employee $by, Sale $sale, array $lines, string $reason): array
    {
        $wanted = $this->sumBy($lines, 'sale_item_id', 'qty');

        return DB::transaction(function () use ($by, $sale, $wanted, $reason) {
            $store = Store::locked();
            $items = SaleItem::where('sale_id', $sale->id)->whereIn('id', array_keys($wanted))->get()->keyBy('id');
            $returned = RefundItem::whereIn('sale_item_id', $items->keys())
                ->groupBy('sale_item_id')
                ->selectRaw('sale_item_id, SUM(qty) as qty')
                ->pluck('qty', 'sale_item_id');

            $total = $cost = 0;
            foreach ($wanted as $itemId => $qty) {
                $item = $items->get($itemId) ?? $this->fail('items', 'Этого товара нет в чеке №'.$sale->number);
                $left = $item->qty - (int) ($returned[$itemId] ?? 0);
                if ($qty > $left) {
                    $this->fail('items', "Нельзя вернуть больше, чем куплено: «{$item->name}», доступно {$left} шт");
                }
                $total += $qty * $item->price; // не больше суммы самого чека
                $cost += $qty * $item->cost;
            }

            $productIds = $items->pluck('product_id')->filter()->unique()->all();
            $products = Product::whereIn('id', $productIds)->lockForUpdate()->get()->keyBy('id');

            $refund = Refund::create([
                'number' => $store->takeNumber('return'),
                'sale_id' => $sale->id,
                'employee_id' => $by->id,
                'payment' => $sale->payment,
                'reason' => $reason,
                'total' => $total,
                'cost_total' => $cost,
            ]);

            foreach ($wanted as $itemId => $qty) {
                $item = $items->get($itemId);
                RefundItem::create([
                    'return_id' => $refund->id,
                    'sale_item_id' => $item->id,
                    'product_id' => $item->product_id,
                    'name' => $item->name,
                    'qty' => $qty,
                    'price' => $item->price,
                    'cost' => $item->cost,
                ]);
                if ($p = $products->get($item->product_id)) {
                    $p->stock += $qty;
                    $p->save();
                }
            }

            return [$refund, $products->values()];
        });
    }

    /**
     * Приход: увеличивает остатки; ненулевая закупочная цена становится текущей ценой товара.
     * Один товар можно принять несколькими строками по разным ценам: каждая сохраняется со своей ценой,
     * текущей становится последняя.
     *
     * @param  array<int, array{product_id:int, qty:int, cost?:?int}>  $lines  без cost — по текущей закупочной цене
     * @return array{0: Income, 1: Collection<int, Product>}
     */
    public function receive(Employee $by, ?string $supplier, array $lines): array
    {
        return DB::transaction(function () use ($by, $supplier, $lines) {
            $store = Store::locked();
            $products = Product::whereIn('id', array_column($lines, 'product_id'))->lockForUpdate()->get()->keyBy('id');

            $rows = [];
            $total = 0;
            foreach ($lines as $l) {
                $p = $products->get((int) $l['product_id']) ?? $this->fail('items', 'Товар удалён из каталога — уберите его из прихода');
                $qty = (int) $l['qty'];
                $cost = (int) ($l['cost'] ?? $p->buy_price);

                $rows["{$p->id}|{$cost}"] ??= ['product_id' => $p->id, 'name' => $p->name, 'qty' => 0, 'cost' => $cost];
                $rows["{$p->id}|{$cost}"]['qty'] += $qty;
                $total = $this->addLine($total, $qty, $cost);

                $p->stock += $qty;
                if ($p->stock > self::MAX_STOCK) {
                    $this->fail('items', "Остаток «{$p->name}» станет больше ".number_format(self::MAX_STOCK, 0, '', ' ').' шт — проверьте количество');
                }
                if ($cost > 0) {
                    $p->buy_price = $cost;
                }
            }

            $income = Income::create([
                'number' => $store->takeNumber('income'),
                'employee_id' => $by->id,
                'supplier' => $supplier !== null && trim($supplier) !== '' ? trim($supplier) : null,
                'total' => $total,
            ]);
            foreach ($rows as $row) {
                IncomeItem::create(['income_id' => $income->id] + $row);
            }
            $products->each->save();

            return [$income, $products->values()];
        });
    }

    /**
     * Инвентаризация: учётный остаток фиксируется на момент проведения, затем становится равен факту.
     *
     * @param  array<int, array{product_id:int, actual:int}>  $counts
     * @return array{0: Audit, 1: Collection<int, Product>}
     */
    public function audit(Employee $by, array $counts): array
    {
        $actual = [];
        foreach ($counts as $c) {
            $actual[(int) $c['product_id']] = (int) $c['actual'];
        }

        return DB::transaction(function () use ($by, $actual) {
            $store = Store::locked();
            $products = Product::whereIn('id', array_keys($actual))->lockForUpdate()->get()->keyBy('id');
            $audit = Audit::create(['number' => $store->takeNumber('audit'), 'employee_id' => $by->id]);

            foreach ($actual as $id => $count) {
                $p = $products->get($id);
                if (! $p) {
                    continue; // товар удалили, пока шёл пересчёт
                }
                AuditItem::create([
                    'audit_id' => $audit->id,
                    'product_id' => $p->id,
                    'name' => $p->name,
                    'expected' => $p->stock,
                    'actual' => $count,
                    'cost' => $p->buy_price,
                ]);
                $p->stock = $count;
                $p->save();
            }

            return [$audit, $products->values()];
        });
    }

    /** Новый товар; начальный остаток оформляется приходом «Начальный остаток». */
    public function createProduct(Employee $by, array $data, int $openingStock): Product
    {
        return DB::transaction(function () use ($by, $data, $openingStock) {
            $product = Product::create($data + ['buy_price' => 0, 'stock' => 0]);
            if ($openingStock > 0) {
                $this->receive($by, Income::OPENING_SUPPLIER, [['product_id' => $product->id, 'qty' => $openingStock, 'cost' => $product->buy_price]]);
            }

            return $product->refresh();
        });
    }

    /** Меняет карточку товара (не остаток) и записывает в журнал, кто и что поменял. */
    public function updateProduct(Employee $by, Product $product, array $data): Product
    {
        return DB::transaction(function () use ($by, $product, $data) {
            Store::locked();
            $p = Product::lockForUpdate()->findOrFail($product->id)->fill($data);
            $changes = [];
            foreach (array_keys($p->getDirty()) as $field) {
                $changes[$field] = [$p->getOriginal($field), $p->{$field}];
            }
            $p->save();
            if ($changes) {
                $this->logChange($by, $p, 'update', $changes);
            }

            return $p;
        });
    }

    /** Убирает товар из каталога. Его цены остаются в журнале — по ним проводятся офлайн-чеки, которые ещё не дошли. */
    public function deleteProduct(Employee $by, Product $product): void
    {
        DB::transaction(function () use ($by, $product) {
            Store::locked();
            $p = Product::lockForUpdate()->findOrFail($product->id);
            $this->logChange($by, $p, 'delete', [
                'sell_price' => [$p->sell_price, null],
                'buy_price' => [$p->buy_price, null],
                'stock' => [$p->stock, null],
            ]);
            $p->delete();
        });
    }

    private function logChange(Employee $by, Product $p, string $action, array $changes): void
    {
        ProductChange::create(['product_id' => $p->id, 'employee_id' => $by->id, 'action' => $action, 'name' => $p->name, 'changes' => $changes]);
    }

    public function newBarcode(): string
    {
        do {
            $code = Ean13::internal();
        } while (Product::where('barcode', $code)->exists());

        return $code;
    }

    /** Склеивает повторяющиеся строки (один товар дважды) в одну с суммой количества. */
    private function sumBy(array $lines, string $key, string $field): array
    {
        $out = [];
        foreach ($lines as $l) {
            $id = (int) $l[$key];
            $out[$id] = ($out[$id] ?? 0) + (int) $l[$field];
        }

        return $out;
    }

    /** Прибавляет строку к сумме документа и не даёт сумме выйти за предел. */
    private function addLine(int $sum, int $qty, int $price): int
    {
        $sum += $qty * $price;
        if ($sum > self::MAX_TOTAL) {
            $this->fail('items', 'Сумма слишком большая — проверьте количество и цены');
        }

        return $sum;
    }

    private function fail(string $field, string $message): never
    {
        throw ValidationException::withMessages([$field => $message]);
    }
}
