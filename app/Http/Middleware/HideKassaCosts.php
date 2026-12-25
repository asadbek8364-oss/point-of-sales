<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Продавцу без права «Закупочные цены и прибыль» (Employee::RIGHTS, costs) эти цифры не уходят ни в одном ответе.
 * Поля обнуляются здесь, на выходе, а не в каждом отчёте отдельно — так новое место не забудет их скрыть.
 */
class HideKassaCosts
{
    /** Поля, по которым видна закупка или прибыль. */
    private const FIELDS = [
        'buy_price', 'margin_pct', 'profit', 'cost', 'markup', 'order_sum', 'frozen', 'dead_frozen', 'shortage_sum', 'surplus_sum',
    ];

    public function handle(Request $request, Closure $next): Response
    {
        $response = $next($request);
        if ($response instanceof JsonResponse && ! $request->attributes->get('kassa_employee')?->may('costs')) {
            $response->setData($this->strip($response->getData(true)));
        }

        return $response;
    }

    private function strip(array $data): array
    {
        // В приходе закупка — это и сумма документа, и сумма строки.
        $hidden = [
            ...self::FIELDS,
            ...(array_key_exists('supplier', $data) ? ['total'] : []),
            ...(array_key_exists('cost', $data) ? ['sum'] : []),
        ];
        foreach ($data as $key => $value) {
            if (in_array($key, $hidden, true)) {
                $data[$key] = null;
            } elseif (is_array($value)) {
                $data[$key] = $this->strip($value);
            }
        }

        return $data;
    }
}
