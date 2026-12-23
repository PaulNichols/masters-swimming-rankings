import { chromium } from 'playwright';
import { setTimeout as sleep } from 'node:timers/promises';

const sourceHeaders = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-AU,en;q=0.9',
    'user-agent': 'Mozilla/5.0 (compatible; masters-swimming-rankings-data-refresh/1.0)',
};
const browserTimeout = 45_000;

export function sourceProblem(html, kind) {
    if (!html.trim()) {
        return 'Empty source response';
    }
    if (/<title[^>]*>\s*(?:one moment|just a moment)|request is being verified|cf-chl-|captcha/iu.test(html)) {
        return 'Source returned a browser check instead of results';
    }
    if (kind === 'ranking') {
        if (!/<td\b[^>]*class=["']stroke["']/iu.test(html)) {
            return 'Missing expected ranking event tables';
        }
    } else if (!/Individual Result History/iu.test(html)
        || !/<select\b[^>]*name=["']year["']/iu.test(html)
        || !/<input\b[^>]*name=["']name["']/iu.test(html)) {
        return 'Missing expected result history page';
    }
    return undefined;
}

export function createSourceClient({ fetchImpl = fetch, browserLoader, log = console.warn, delay = sleep } = {}) {
    let browser;
    let context;
    const browserOrigins = new Set();
    const pages = new Map();

    async function waitForSource(page, kind) {
        try {
            await page.waitForFunction((sourceKind) => {
                if (/one moment|just a moment/i.test(document.title)
                    || /request is being verified/i.test(document.body?.textContent ?? '')) {
                    return false;
                }
                return sourceKind === 'ranking'
                    ? document.querySelector('td.stroke') !== null
                    : /Individual Result History/i.test(document.body?.textContent ?? '')
                        && document.querySelector('select[name="year"]') !== null
                        && document.querySelector('input[name="name"]') !== null;
            }, kind, { timeout: browserTimeout });
        } catch (error) {
            throw new Error(`Expected ${kind} page was not ready within ${browserTimeout} ms.`, { cause: error });
        }
    }

    async function loadInBrowser(url, { kind, body }) {
        if (!browser) {
            browser = await chromium.launch({
                headless: true,
                ...(process.platform === 'win32' ? { channel: 'msedge' } : {}),
            });
            context = await browser.newContext({ locale: 'en-AU' });
        }
        const origin = new URL(url).origin;
        let page = pages.get(origin);
        if (!page) {
            page = await context.newPage();
            page.setDefaultTimeout(browserTimeout);
            pages.set(origin, page);
        }

        await page.goto(String(url), { waitUntil: 'domcontentloaded', timeout: browserTimeout });
        await waitForSource(page, kind);
        if (body) {
            // E1000 reads POST fields; submitting its own form preserves the browser session.
            await page.locator('select[name="year"]').selectOption(body.year);
            await page.locator('input[name="name"]').fill(body.name);
            await page.locator('input[name="aussiid"]').fill(body.aussiid ?? '');
            await page.locator('input[name="Show"]').click();
            await waitForSource(page, kind);
        }
        return page.content();
    }

    return {
        async read(url, options) {
            const { origin, pathname } = new URL(url);
            const source = origin + pathname;
            if (!browserOrigins.has(origin)) {
                let reason;
                // Both the GETs and the E1000 form POST are read-only searches.
                for (let attempt = 0; attempt < 3; attempt++) {
                    let response;
                    try {
                        response = await fetchImpl(url, {
                            headers: options.body
                                ? { ...sourceHeaders, 'content-type': 'application/x-www-form-urlencoded' }
                                : sourceHeaders,
                            ...(options.body ? { method: 'POST', body: new URLSearchParams(options.body) } : {}),
                            signal: AbortSignal.timeout(15_000),
                        });
                        const html = await response.text();
                        reason = response.ok ? sourceProblem(html, options.kind) : `HTTP ${response.status}`;
                        if (!reason) return html;
                        if (![408, 429, 500, 502, 503, 504].includes(response.status)) break;
                    } catch {
                        reason = 'Network error';
                    }
                    const retryAfter = response?.headers.get('retry-after');
                    const requested = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
                    const wait = Math.max(attempt === 0 ? 5000 : 20000, requested || 0);
                    if (wait > 120000 || attempt === 2) {
                        throw new Error(`${reason} at ${source}. Refresh stopped to preserve existing rankings.`);
                    }
                    log(`${reason} at ${source}. Retrying after ${wait} ms.`);
                    await delay(wait);
                }
                log(`${reason}: ${source}. Switching to browser refresh.`);
                browserOrigins.add(origin);
            }

            // Let the site's own JavaScript finish. One delayed retry covers temporary outages.
            for (let attempt = 0; ; attempt++) {
                try {
                    const html = await (browserLoader ?? loadInBrowser)(url, options);
                    const problem = sourceProblem(html, options.kind);
                    if (!problem) return html;
                    throw new Error(problem);
                } catch (error) {
                    if (attempt === 1) {
                        throw new Error(`Browser refresh failed for ${source}; existing data will not be replaced. ${error.message}`, { cause: error });
                    }
                    log(`Browser results unavailable for ${source}. Retrying once after 60 seconds.`);
                    await delay(60_000);
                }
            }
        },
        async close() {
            await browser?.close();
        },
    };
}
