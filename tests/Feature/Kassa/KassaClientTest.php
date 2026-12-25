<?php

namespace Tests\Feature\Kassa;

use App\Rules\KassaPin;
use Tests\TestCase;

/** Статика public/kassa: ошибки, которые не видны, пока кассу не откроют без связи или не взломают страницу. */
class KassaClientTest extends TestCase
{
    private function source(string $file): string
    {
        return file_get_contents(public_path('kassa/'.$file));
    }

    public function test_offline_shell_has_every_file_the_app_loads(): void
    {
        preg_match('/const SHELL = \[(.*?)\];/s', $this->source('sw.js'), $list);
        preg_match_all("~'\./([^']+)'~", $list[1], $shell);
        // Несуществующий файл в списке срывает установку service worker целиком: без связи касса не откроется.
        foreach ($shell[1] as $file) {
            $this->assertFileExists(public_path('kassa/'.$file));
        }

        preg_match_all("~url\('([^':]+)'\)~", $this->source('styles.css'), $fonts);
        preg_match("~ZXING_URL = '([^']+)'~", $this->source('app.js'), $scanner);
        $this->assertCount(7, $fonts[1]);
        $this->assertSame([], array_diff(['index.html', 'app.js', 'styles.css', $scanner[1], ...$fonts[1]], $shell[1]));
    }

    public function test_page_runs_only_its_own_code_and_talks_only_to_its_server(): void
    {
        $html = $this->source('index.html');
        preg_match('~http-equiv="Content-Security-Policy" content="([^"]+)"~', $html, $csp);
        $this->assertStringStartsWith("default-src 'self';", $csp[1]);
        $this->assertStringNotContainsString('script-src', $csp[1]);
        $this->assertDoesNotMatchRegularExpression('~<script(?![^>]*\ssrc=)|\son\w+=~i', $html);

        foreach (['index.html', 'app.js', 'styles.css', 'sw.js'] as $file) {
            preg_match_all('~(?:https?:)?//[a-z0-9-]+\.[a-z0-9.-]+[^\s"\')]*~i', $this->source($file), $urls);
            $this->assertSame([], array_values(array_diff($urls[0], ['http://www.w3.org/2000/svg'])), $file);
        }
    }

    public function test_device_warns_about_the_same_simple_pins_as_the_server(): void
    {
        preg_match('/COMMON_PINS = \[([^\]]+)\]/', $this->source('app.js'), $m);
        preg_match_all("/'(\d+)'/", $m[1], $pins);
        $server = (new \ReflectionClassConstant(KassaPin::class, 'COMMON'))->getValue();
        $this->assertEqualsCanonicalizing($server, $pins[1]);
    }
}
