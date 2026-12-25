<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/** Пропускает владельца и продавца, которому владелец оставил это право (Employee::RIGHTS). */
class EnsureKassaRight
{
    private const REFUSAL = [
        'products' => 'Владелец отключил вам изменение товаров и цен',
        'audit' => 'Владелец отключил вам инвентаризацию',
    ];

    public function handle(Request $request, Closure $next, string $right): Response
    {
        if (! $request->attributes->get('kassa_employee')?->may($right)) {
            return response()->json(['message' => self::REFUSAL[$right]], Response::HTTP_FORBIDDEN);
        }

        return $next($request);
    }
}
