<?php

use App\Http\Middleware\AuthenticateKassa;
use App\Http\Middleware\EnforceAbsoluteSessionLifetime;
use App\Http\Middleware\EnsureActiveCashierShift;
use App\Http\Middleware\EnsureBotGuard;
use App\Http\Middleware\EnsureKassaOwner;
use App\Http\Middleware\EnsureKassaRight;
use App\Http\Middleware\EnsureNotInstalled;
use App\Http\Middleware\EnsurePublicRegistrationEnabled;
use App\Http\Middleware\EnsureRecentPasswordConfirmation;
use App\Http\Middleware\HandleInertiaRequests;
use App\Http\Middleware\HideKassaCosts;
use App\Http\Middleware\SecureHeaders;
use App\Http\Middleware\SetLocale;
use Illuminate\Auth\AuthenticationException;
use Illuminate\Database\Eloquent\ModelNotFoundException;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Middleware\AddLinkHeadersForPreloadedAssets;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use Inertia\Inertia;
use Laravel\Sanctum\Exceptions\MissingAbilityException;
use Laravel\Sanctum\Http\Middleware\CheckAbilities;
use Spatie\Permission\Exceptions\UnauthorizedException;
use Spatie\Permission\Middleware\PermissionMiddleware;
use Spatie\Permission\Middleware\RoleMiddleware;
use Spatie\Permission\Middleware\RoleOrPermissionMiddleware;
use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\HttpKernel\Exception\HttpExceptionInterface;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware) {
        $middleware->web(append: [
            SetLocale::class,
            SecureHeaders::class,
            EnforceAbsoluteSessionLifetime::class,
            HandleInertiaRequests::class,
            AddLinkHeadersForPreloadedAssets::class,
        ]);

        $middleware->alias([
            'role' => RoleMiddleware::class,
            'permission' => PermissionMiddleware::class,
            'role_or_permission' => RoleOrPermissionMiddleware::class,
            'active_shift' => EnsureActiveCashierShift::class,
            'registration.enabled' => EnsurePublicRegistrationEnabled::class,
            'bot.guard' => EnsureBotGuard::class,
            'setup.notinstalled' => EnsureNotInstalled::class,
            'step_up' => EnsureRecentPasswordConfirmation::class,
            'abilities' => CheckAbilities::class,
            'kassa.auth' => AuthenticateKassa::class,
            'kassa.owner' => EnsureKassaOwner::class,
            'kassa.may' => EnsureKassaRight::class,
            'kassa.costs' => HideKassaCosts::class,
        ]);
    })
    ->withExceptions(function (Exceptions $exceptions) {
        $exceptions->render(function (Throwable $exception, Request $request) {
            if ($exception instanceof ValidationException) {
                return null;
            }

            // Authenticated token lacks a required ability → 403, not 401/500.
            if ($exception instanceof MissingAbilityException) {
                return response()->json([
                    'message' => $exception->getMessage() ?: 'Missing required ability.',
                ], Response::HTTP_FORBIDDEN);
            }

            // Session expired / not logged in → redirect to login (bukan 500)
            // But for JSON/API requests, return 401 JSON instead.
            if ($exception instanceof AuthenticationException) {
                if ($request->expectsJson() || $request->is('api/*')) {
                    return response()->json([
                        'message' => 'Unauthenticated.',
                    ], Response::HTTP_UNAUTHORIZED);
                }

                return redirect()->guest(route('login'));
            }

            $status = match (true) {
                $exception instanceof UnauthorizedException => Response::HTTP_FORBIDDEN,
                $exception instanceof HttpExceptionInterface => $exception->getStatusCode(),
                default => Response::HTTP_INTERNAL_SERVER_ERROR,
            };

            if ($request->expectsJson()) {
                $message = match (true) {
                    $exception instanceof UnauthorizedException => __('Anda tidak memiliki izin untuk mengakses halaman tersebut.'),
                    // Internal errors carry SQL, file paths and class names: they belong in the log, not in the response.
                    ! config('app.debug') && (! $exception instanceof HttpExceptionInterface
                        || $exception->getPrevious() instanceof ModelNotFoundException) => '',
                    default => $exception->getMessage(),
                };

                return response()->json([
                    'message' => $message ?: Response::$statusTexts[$status] ?? 'Server Error',
                ], $status);
            }

            if (! in_array($status, [
                Response::HTTP_UNAUTHORIZED,
                Response::HTTP_FORBIDDEN,
                Response::HTTP_NOT_FOUND,
                419,
                Response::HTTP_TOO_MANY_REQUESTS,
                Response::HTTP_INTERNAL_SERVER_ERROR,
                Response::HTTP_SERVICE_UNAVAILABLE,
            ], true)) {
                return null;
            }

            // Custom error page only when APP_DEBUG=false; debug mode keeps Laravel's
            // default error screen so the real message/trace stays visible.
            if (config('app.debug')) {
                return null;
            }

            return Inertia::render('Error', [
                'status' => $status,
                'homeUrl' => $request->user() ? route('dashboard') : url('/'),
                'homeLabel' => $request->user() ? __('Kembali ke Dashboard') : __('Kembali ke Beranda'),
            ])->toResponse($request)->setStatusCode($status);
        });
    })->create();
