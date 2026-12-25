<?php

namespace App\Models\Kassa;

use Carbon\CarbonInterface;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Str;

/** Вход сотрудника на устройстве. store_id — магазин, в котором он сейчас работает. */
class Token extends Model
{
    public const TTL_DAYS = 30;

    public const MAX_DAYS = 90;

    protected $table = 'kassa_tokens';

    protected $fillable = ['employee_id', 'store_id', 'token_hash', 'last_used_at', 'expires_at'];

    protected $casts = [
        'store_id' => 'integer',
        'last_used_at' => 'datetime',
        'expires_at' => 'datetime',
    ];

    /** Сотрудник любого магазина: токен ищется до того, как известен магазин запроса. */
    public function employee()
    {
        return $this->belongsTo(Employee::class, 'employee_id')->withoutGlobalScopes();
    }

    /**
     * Новый вход: [запись, открытое значение токена] — в базе хранится только хеш.
     * Заодно убирает просроченные входы: планировщик задач для кассы не нужен.
     *
     * @return array{0: self, 1: string}
     */
    public static function issue(Employee $employee, Store $store): array
    {
        static::query()->where('expires_at', '<=', now())->delete();

        $plain = Str::random(48);
        $token = static::create([
            'employee_id' => $employee->id,
            'store_id' => $store->id,
            'token_hash' => hash('sha256', $plain),
            'last_used_at' => now(),
            'expires_at' => static::expiry(now()),
        ]);

        return [$token, $plain];
    }

    /** До какого времени действует вход: продлевается при активности, но не дольше предельного срока со дня входа. */
    public static function expiry(CarbonInterface $issuedAt): CarbonInterface
    {
        return now()->addDays(config('kassa.token_ttl_days', self::TTL_DAYS))
            ->min($issuedAt->copy()->addDays(config('kassa.token_max_days', self::MAX_DAYS)));
    }

    public static function findValid(string $plain): ?self
    {
        return static::query()
            ->where('token_hash', hash('sha256', $plain))
            ->where('expires_at', '>', now())
            ->with('employee')
            ->first();
    }
}
