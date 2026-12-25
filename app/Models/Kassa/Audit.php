<?php

namespace App\Models\Kassa;

use App\Models\Kassa\Concerns\BelongsToStore;
use Illuminate\Database\Eloquent\Model;

/** Инвентаризация: сверка фактических остатков с учётом. */
class Audit extends Model
{
    use BelongsToStore;

    protected $table = 'kassa_audits';

    protected $fillable = ['number', 'employee_id', 'created_at', 'updated_at'];

    protected $casts = [
        'number' => 'integer',
    ];

    public function items()
    {
        return $this->hasMany(AuditItem::class, 'audit_id');
    }

    /** Кто провёл документ — даже если сейчас этот сотрудник работает в другом магазине. */
    public function employee()
    {
        return $this->belongsTo(Employee::class, 'employee_id')->withoutGlobalScopes();
    }
}
