<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * «Касса и склад»: права продавца и журнал изменений товаров.
 *
 * - Права включены по умолчанию, поэтому после обновления продавцы работают как раньше.
 *   Владелец выключает лишнее в карточке сотрудника; на владельцев права не влияют.
 * - kassa_product_changes — кто и что изменил в товаре (в том числе цену) и кто его удалил.
 *   Строки только добавляются. Внешнего ключа на товар нет: запись нужна и после его удаления.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::table('kassa_employees', function (Blueprint $t) {
            $t->boolean('can_products')->default(true); // добавлять товары и менять цены
            $t->boolean('can_audit')->default(true);    // проводить инвентаризацию
            $t->boolean('can_costs')->default(true);    // видеть закупочные цены и прибыль
        });

        Schema::create('kassa_product_changes', function (Blueprint $t) {
            $t->id();
            $t->foreignId('store_id')->constrained('kassa_stores')->cascadeOnDelete();
            $t->unsignedBigInteger('product_id');
            $t->foreignId('employee_id')->nullable()->constrained('kassa_employees')->nullOnDelete();
            $t->string('action', 10); // update | delete
            $t->string('name', 80);
            $t->json('changes'); // {"sell_price": [было, стало]}; при удалении «стало» — null
            $t->timestamp('created_at');
            $t->index(['store_id', 'created_at']);
            $t->index(['store_id', 'product_id']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('kassa_product_changes');
        Schema::table('kassa_employees', function (Blueprint $t) {
            $t->dropColumn(['can_products', 'can_audit', 'can_costs']);
        });
    }
};
