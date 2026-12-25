<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * «Касса и склад»: ключ повтора чека (client_uuid) уникален в пределах магазина, как номер и штрих-код.
 * Раньше он был один на все магазины: чек с ключом из чужого магазина падал с ошибкой 500,
 * а офлайн-очередь получала в ответ чужой чек.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('kassa_sales', function (Blueprint $t) {
            $t->dropUnique(['client_uuid']);
            $t->unique(['store_id', 'client_uuid']);
        });
    }

    public function down(): void
    {
        Schema::table('kassa_sales', function (Blueprint $t) {
            $t->dropUnique(['store_id', 'client_uuid']);
            $t->unique(['client_uuid']);
        });
    }
};
