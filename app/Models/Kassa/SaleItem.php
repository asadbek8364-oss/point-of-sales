<?php

namespace App\Models\Kassa;

use App\Models\Kassa\Concerns\BelongsToStore;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

class SaleItem extends Model
{
    use BelongsToStore;

    /** Продано за вычетом возвращённого — для запросов с withReturned(). */
    public const NET_QTY = '(kassa_sale_items.qty - COALESCE(returned.qty, 0))';

    public $timestamps = false;

    protected $table = 'kassa_sale_items';

    protected $fillable = ['sale_id', 'product_id', 'name', 'qty', 'price', 'cost', 'shortage'];

    protected $casts = [
        'qty' => 'integer',
        'price' => 'integer',
        'cost' => 'integer',
        'shortage' => 'integer',
    ];

    public function sale()
    {
        return $this->belongsTo(Sale::class, 'sale_id');
    }

    public function refundItems()
    {
        return $this->hasMany(RefundItem::class, 'sale_item_id');
    }

    /** Присоединяет к позициям чеков количество, которое по ним вернули (returned.qty). */
    public function scopeWithReturned(Builder $q): Builder
    {
        return $q->leftJoinSub(
            RefundItem::query()->groupBy('sale_item_id')->selectRaw('sale_item_id, SUM(qty) as qty'),
            'returned', 'returned.sale_item_id', '=', 'kassa_sale_items.id',
        );
    }

    /**
     * Незакрытая недостача. В shortage записано, сколько штук офлайн-чека не хватило на складе; это не меняется.
     * Возвращённые штуки снова лежат на складе и учтены, поэтому каждая из них закрывает одну недостающую.
     */
    public function openShortage(): int
    {
        return max(0, $this->shortage - (int) $this->refundItems->sum('qty'));
    }
}
