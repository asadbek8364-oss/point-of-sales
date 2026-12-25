<?php

namespace App\Models\Kassa;

use App\Models\Kassa\Concerns\BelongsToStore;
use Illuminate\Database\Eloquent\Model;

/**
 * Запись о том, кто изменил или удалил товар: changes = {поле: [было, стало]}.
 * По записи об удалении офлайн-чек узнаёт цену товара, который убрали из каталога, пока чек ждал отправки.
 */
class ProductChange extends Model
{
    use BelongsToStore;

    public const UPDATED_AT = null;

    protected $table = 'kassa_product_changes';

    protected $fillable = ['product_id', 'employee_id', 'action', 'name', 'changes'];

    protected $casts = [
        'product_id' => 'integer',
        'changes' => 'array',
    ];

    protected static function booted(): void
    {
        // Журнал только дополняется: исправить или убрать запись через приложение нельзя.
        static::updating(fn () => false);
        static::deleting(fn () => false);
    }

    public function employee()
    {
        return $this->belongsTo(Employee::class, 'employee_id')->withoutGlobalScopes();
    }
}
