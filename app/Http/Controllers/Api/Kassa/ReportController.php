<?php

namespace App\Http\Controllers\Api\Kassa;

use App\Services\Kassa\KassaForecastService;
use App\Services\Kassa\KassaReportService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\Rule;

class ReportController extends KassaController
{
    public function __construct(private readonly KassaReportService $reports, private readonly KassaForecastService $forecasts) {}

    /** Главная: итоги дня, низкие остатки, последние продажи и короткий прогноз. */
    public function dashboard(): JsonResponse
    {
        return response()->json($this->reports->dashboard() + ['forecast' => $this->forecasts->overview()]);
    }

    /** Прогнозы: что скоро закончится (с количеством к заказу) и товары без продаж. */
    public function forecasts(Request $request): JsonResponse
    {
        $data = $this->check($request, [
            'threshold' => ['nullable', 'integer', Rule::in(KassaForecastService::THRESHOLDS)],
            'dead_days' => ['nullable', 'integer', Rule::in(KassaForecastService::DEAD_DAYS)],
        ]);

        return response()->json($this->forecasts->report(
            (int) ($data['threshold'] ?? KassaForecastService::DEFAULT_THRESHOLD),
            (int) ($data['dead_days'] ?? KassaForecastService::DEFAULT_DEAD_DAYS),
        ));
    }

    public function show(Request $request): JsonResponse
    {
        $data = $this->check($request, ['period' => ['required', Rule::in(KassaReportService::PERIODS)]]);

        return response()->json($this->reports->report($data['period']));
    }

    public function journal(Request $request): JsonResponse
    {
        $types = array_keys(KassaReportService::JOURNAL);
        if (! $this->me($request)->isOwner()) {
            $types = array_values(array_diff($types, ['chg']));
        }
        $data = $this->check($request, [
            'type' => ['nullable', Rule::in(['all', ...$types])],
            'q' => 'nullable|string|max:60',
            'offset' => 'nullable|integer|min:0|max:1000000',
            'limit' => 'nullable|integer|min:1|max:200',
        ]);

        return response()->json($this->reports->journal(
            $types, $data['type'] ?? 'all', (string) ($data['q'] ?? ''), (int) ($data['offset'] ?? 0), (int) ($data['limit'] ?? 80),
        ));
    }
}
