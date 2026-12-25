<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/**
 * Transactions created before access tokens existed (or imported without one) get their own token.
 * Public invoice links now require a token, so without it such transactions could not be shared at all.
 */
return new class extends Migration
{
    public function up(): void
    {
        DB::table('transactions')->whereNull('access_token')->select('id')->chunkById(500, function ($rows) {
            foreach ($rows as $row) {
                DB::table('transactions')->where('id', $row->id)->update(['access_token' => (string) Str::uuid()]);
            }
        });
    }

    public function down(): void
    {
        // Tokens may already be in links sent to customers.
    }
};
