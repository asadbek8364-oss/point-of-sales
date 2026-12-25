<?php

namespace App\Support\Kassa;

use App\Models\Kassa\Employee;
use App\Models\Kassa\Token;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\RateLimiter;

/**
 * Защита входа от подбора PIN.
 *
 * PIN короткий, а имена сотрудников видны на экране входа, поэтому число попыток ограничено. Но если запирать
 * сотрудника целиком, любой посторонний из интернета остановит кассу пятью неверными PIN. Поэтому счётчики раздельные:
 *  - знакомое устройство (с него сотрудник уже входил — есть ключ устройства): 5 неверных PIN — пауза 15 минут
 *    только для этого устройства; чужие попытки ему не мешают;
 *  - незнакомое устройство: 5 неверных PIN с одного адреса — пауза для этого адреса и не больше 50 попыток в сутки
 *    на сотрудника со всех адресов вместе. Смена PIN владельцем снимает это ограничение.
 */
class PinGuard
{
    public const MAX_ATTEMPTS = 5;

    public const PAUSE_SECONDS = 900;

    public const MAX_STRANGER_ATTEMPTS = 50;

    public const STRANGER_SECONDS = 86400;

    /**
     * Учитывает попытку входа. Возвращает null, если PIN можно проверять, иначе — почему нельзя.
     * Попытка считается до проверки PIN: пачка одновременных запросов не получает лишних попыток.
     */
    public function deny(int $employeeId, ?Employee $employee, ?string $device, string $ip): ?string
    {
        $key = $this->attemptKey($employeeId, $employee, $device, $ip);
        if (RateLimiter::hit($key, self::PAUSE_SECONDS) > self::MAX_ATTEMPTS) {
            return 'Слишком много попыток. Попробуйте через '.max(1, (int) ceil(RateLimiter::availableIn($key) / 60)).' мин.';
        }
        if ($this->knows($employee, $device)) {
            return null;
        }

        $attempts = RateLimiter::hit($this->strangerKey($employeeId), self::STRANGER_SECONDS);
        if ($attempts <= self::MAX_STRANGER_ATTEMPTS) {
            return null;
        }
        if ($attempts === self::MAX_STRANGER_ATTEMPTS + 1) {
            Log::warning('Касса: вход сотрудника с новых устройств закрыт — слишком много неверных PIN.', ['employee_id' => $employeeId, 'ip' => $ip]);
        }

        return 'Слишком много неверных PIN с незнакомых устройств. Войдите с телефона, где вы уже работали, или попросите владельца сменить вам PIN.';
    }

    /** PIN верный — счётчики начинаются заново. */
    public function passed(Employee $employee, ?string $device, string $ip): void
    {
        RateLimiter::clear($this->attemptKey($employee->id, $employee, $device, $ip));
        if (! $this->knows($employee, $device)) {
            RateLimiter::clear($this->strangerKey($employee->id));
        }
    }

    /** Сотруднику сменили PIN: подбирать старый больше нечего. */
    public function reset(int $employeeId): void
    {
        RateLimiter::clear($this->strangerKey($employeeId));
    }

    /** Закрыт ли вход с незнакомых устройств — владелец видит это в карточке сотрудника. */
    public function strangersBlocked(int $employeeId): bool
    {
        return RateLimiter::tooManyAttempts($this->strangerKey($employeeId), self::MAX_STRANGER_ATTEMPTS);
    }

    /**
     * Ключ устройства — подпись сервера, что с него этот сотрудник вошёл по верному PIN.
     * Хранится на телефоне и остаётся после выхода. Входа не даёт, а после смены PIN перестаёт действовать.
     * Одному входу соответствует один ключ, поэтому получить новый счётчик попыток без верного PIN нельзя.
     */
    public function deviceKey(Token $token): string
    {
        return $token->id.'.'.$this->sign($token->employee, (string) $token->id);
    }

    private function knows(?Employee $employee, ?string $device): bool
    {
        [$id, $sign] = explode('.', (string) $device, 2) + ['', ''];

        return $employee !== null && $id !== '' && hash_equals($this->sign($employee, $id), $sign);
    }

    private function sign(Employee $employee, string $id): string
    {
        return hash_hmac('sha256', "kassa-device|{$employee->id}|{$employee->pin}|{$id}", (string) config('app.key'));
    }

    private function attemptKey(int $employeeId, ?Employee $employee, ?string $device, string $ip): string
    {
        return "kassa-pin:{$employeeId}:".($this->knows($employee, $device) ? 'device:'.sha1((string) $device) : 'ip:'.$this->network($ip));
    }

    private function strangerKey(int $employeeId): string
    {
        return "kassa-pin:{$employeeId}:strangers";
    }

    /** Адреса IPv6 выдают блоками /64 — такой блок считаем одним адресом. */
    private function network(string $ip): string
    {
        $bin = (string) @inet_pton($ip);
        $isV6 = strlen($bin) === 16 && ! str_starts_with($bin, str_repeat("\0", 10)."\xff\xff"); // ::ffff:1.2.3.4 — это IPv4

        return $isV6 ? bin2hex(substr($bin, 0, 8)) : $ip;
    }
}
