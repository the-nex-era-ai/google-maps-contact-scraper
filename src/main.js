import { Actor, log } from 'apify';
import { chromium } from 'playwright';

const MAPS_URL = 'https://www.google.com/maps';
const DEFAULT_MAX_RESULTS = 50;
const MAX_SCROLL_ATTEMPTS_WITHOUT_GROWTH = 8;
const DETAIL_WAIT_MS = 1500;
const WEBSITE_TIMEOUT_MS = 15000;
const SEARCH_RESULTS_WAIT_MS = 7000;
const EMAIL_REGEX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BLOCKED_EMAIL_PREFIXES = [
    'example@',
    'email@',
    'test@',
];

await Actor.init();

try {
    const input = await Actor.getInput() ?? {};
    const searchQuery = typeof input.searchQuery === 'string' ? input.searchQuery.trim() : '';
    const maxResults = Number.isInteger(input.maxResults) ? input.maxResults : DEFAULT_MAX_RESULTS;

    if (!searchQuery) {
        throw new Error('Input "searchQuery" must be a non-empty string.');
    }

    if (maxResults < 1 || maxResults > 500) {
        throw new Error('Input "maxResults" must be between 1 and 500.');
    }

    log.info(`Starting Google Maps scrape for "${searchQuery}" with maxResults=${maxResults}`);

    const browser = await chromium.launch({
        headless: true,
        args: [
            '--disable-blink-features=AutomationControlled',
            '--no-sandbox',
        ],
    });

    try {
        const context = await browser.newContext({
            viewport: { width: 1440, height: 900 },
            locale: 'en-US',
            userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        });

        const mapsPage = await context.newPage();
        await navigateToGoogleMaps(mapsPage);
        await performSearch(mapsPage, searchQuery);

        const listUrls = await collectListingUrls(mapsPage, maxResults);
        log.info(`Collected ${listUrls.length} Google Maps listing URLs.`);

        const results = [];
        const seenNamesAndPhones = new Set();

        for (const [index, url] of listUrls.entries()) {
            log.info(`Processing listing ${index + 1}/${listUrls.length}`);

            try {
                const details = await extractListingDetails(mapsPage, url);
                const dedupeKey = `${details.name ?? ''}::${details.phone ?? ''}::${details.address ?? ''}`.toLowerCase();

                if (!details.name || seenNamesAndPhones.has(dedupeKey)) {
                    continue;
                }

                seenNamesAndPhones.add(dedupeKey);

                if (details.websiteUrl) {
                    details.email = await extractEmailFromWebsite(context, details.websiteUrl);
                } else {
                    details.email = null;
                }

                const item = {
                    searchQuery,
                    ...details,
                    scrapedAt: new Date().toISOString(),
                };

                results.push(item);
                await Actor.pushData(item);
            } catch (error) {
                log.warning(`Failed to process listing URL: ${url}`, { error: error.message });
            }
        }

        log.info(`Finished. Pushed ${results.length} dataset items.`);
    } finally {
        await browser.close();
    }
} finally {
    await Actor.exit();
}

async function navigateToGoogleMaps(page) {
    await page.goto(MAPS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await dismissConsentDialog(page);
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
}

async function dismissConsentDialog(page) {
    const consentSelectors = [
        'button:has-text("Accept all")',
        'button:has-text("I agree")',
        'button[aria-label="Accept all"]',
        'form button',
    ];

    for (const selector of consentSelectors) {
        const button = page.locator(selector).first();
        if (await button.count()) {
            try {
                await button.click({ timeout: 3000 });
                await page.waitForTimeout(1000);
                return;
            } catch {
                // Continue to the next selector.
            }
        }
    }
}

async function performSearch(page, searchQuery) {
    const directSearchUrl = `https://www.google.com/maps/search/${encodeURIComponent(searchQuery)}`;
    log.info('Navigating directly to Google Maps search URL.', { directSearchUrl });
    await page.goto(directSearchUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await dismissConsentDialog(page);
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(SEARCH_RESULTS_WAIT_MS);
    await logSelectorPresence(page, 'after direct search navigation');
    await page.screenshot({ path: 'debug.png' }).catch((error) => {
        log.warning('Failed to save debug screenshot.', { error: error.message });
    });

    const hasResults = await hasVisibleSearchResults(page);
    if (hasResults) {
        return;
    }

    log.warning('Direct Maps search URL did not expose results, falling back to the search box.');
    await navigateToGoogleMaps(page);

    const searchInput = page.locator('input#searchboxinput').first();
    await searchInput.waitFor({ state: 'visible', timeout: 30000 });
    await searchInput.fill(searchQuery);
    await page.keyboard.press('Enter');

    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(SEARCH_RESULTS_WAIT_MS);
    await logSelectorPresence(page, 'after search box submit');
    await page.screenshot({ path: 'debug.png' }).catch((error) => {
        log.warning('Failed to save debug screenshot.', { error: error.message });
    });
}

async function collectListingUrls(page, maxResults) {
    await ensureResultsFeed(page);

    const urls = new Set();
    let previousCount = 0;
    let stagnantScrolls = 0;
    const selectors = [
        'a[href*="/maps/place/"]',
        'div[role="feed"] a',
        '[data-result-index] a',
    ];

    while (urls.size < maxResults && stagnantScrolls < MAX_SCROLL_ATTEMPTS_WITHOUT_GROWTH) {
        const selectorCounts = await getSelectorCounts(page, selectors);
        log.info('Collecting listing URLs from results page.', {
            currentUrlCount: urls.size,
            selectorCounts,
            pageUrl: page.url(),
        });

        const batches = await Promise.all(selectors.map(async (selector) => {
            const hrefs = await page.$$eval(selector, (anchors) => {
                return anchors
                    .map((anchor) => anchor.href)
                    .filter((href) => typeof href === 'string' && href.includes('/maps/place/'));
            }).catch(() => []);

            log.info('Selector extraction result.', { selector, foundUrls: hrefs.length });
            return hrefs;
        }));

        const batch = batches.flat();

        for (const href of batch) {
            urls.add(sanitizeGoogleMapsUrl(href));
            if (urls.size >= maxResults) break;
        }

        if (urls.size === previousCount) {
            stagnantScrolls += 1;
        } else {
            previousCount = urls.size;
            stagnantScrolls = 0;
        }

        await scrollResultsFeed(page);
    }

    return Array.from(urls).slice(0, maxResults);
}

async function ensureResultsFeed(page) {
    const possibleFeeds = [
        'div[role="feed"]',
        'div[aria-label][role="feed"]',
        '[data-result-index]',
    ];

    for (const selector of possibleFeeds) {
        const feed = page.locator(selector).first();
        if (await feed.count()) {
            await feed.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {});
            return;
        }
    }

    await page.waitForSelector('a[href*="/maps/place/"], div[role="feed"] a, [data-result-index] a', { timeout: 30000 });
}

async function scrollResultsFeed(page) {
    const feed = page.locator('div[role="feed"]').first();

    if (await feed.count()) {
        await feed.evaluate((node) => {
            node.scrollBy(0, Math.max(node.clientHeight * 0.8, 800));
        }).catch(() => {});
    } else {
        await page.mouse.wheel(0, 2000).catch(() => {});
    }

    await page.waitForTimeout(1500);
}

async function hasVisibleSearchResults(page) {
    const selectorCounts = await getSelectorCounts(page, [
        'a[href*="/maps/place/"]',
        'div[role="feed"] a',
        '[data-result-index] a',
    ]);
    log.info('Search results visibility check.', { selectorCounts, pageUrl: page.url() });
    return Object.values(selectorCounts).some((count) => count > 0);
}

async function logSelectorPresence(page, context) {
    const selectorCounts = await getSelectorCounts(page, [
        'input#searchboxinput',
        'div[role="feed"]',
        'a[href*="/maps/place/"]',
        'div[role="feed"] a',
        '[data-result-index] a',
    ]);
    log.info(`Selector presence ${context}.`, { selectorCounts, pageUrl: page.url() });
}

async function getSelectorCounts(page, selectors) {
    const counts = {};

    for (const selector of selectors) {
        counts[selector] = await page.locator(selector).count().catch(() => 0);
    }

    return counts;
}

async function extractListingDetails(page, url) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(DETAIL_WAIT_MS);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    const name = await getText(page, 'h1');
    const category = await getCategory(page);
    const address = await getButtonInfoText(page, 'Address');
    const phone = await getButtonInfoText(page, 'Phone');
    const websiteUrl = await getWebsiteUrl(page);
    const rating = await getRating(page);
    const reviewCount = await getReviewCount(page);

    return {
        name,
        address,
        phone,
        websiteUrl,
        email: null,
        rating,
        reviewCount,
        category,
        googleMapsUrl: page.url(),
    };
}

async function getText(page, selector) {
    const locator = page.locator(selector).first();
    if (!await locator.count()) return null;

    try {
        const text = await locator.textContent({ timeout: 5000 });
        return cleanText(text);
    } catch {
        return null;
    }
}

async function getButtonInfoText(page, label) {
    const candidates = [
        `button[data-item-id*="${label.toLowerCase()}"]`,
        `button[aria-label^="${label}:"]`,
        `button[aria-label*="${label}"]`,
    ];

    for (const selector of candidates) {
        const locator = page.locator(selector).first();
        if (!await locator.count()) continue;

        try {
            const ariaLabel = await locator.getAttribute('aria-label');
            const textContent = await locator.textContent();
            const raw = ariaLabel || textContent;
            return normalizeLabeledValue(label, raw);
        } catch {
            // Try the next selector.
        }
    }

    return null;
}

async function getCategory(page) {
    const selectors = [
        'button[jsaction*="pane.rating.category"]',
        'button[aria-label*="Category"]',
        'div[role="main"] button',
    ];

    for (const selector of selectors) {
        const locators = page.locator(selector);
        const count = await locators.count();

        for (let i = 0; i < Math.min(count, 10); i += 1) {
            const locator = locators.nth(i);

            try {
                const ariaLabel = await locator.getAttribute('aria-label');
                const textContent = cleanText(await locator.textContent());
                const candidate = cleanText(ariaLabel) || textContent;

                if (!candidate) continue;
                if (/reviews?/i.test(candidate)) continue;
                if (/website|directions|save|share|call|address|phone/i.test(candidate)) continue;
                if (selector.includes('pane.rating.category')) return textContent || normalizeLabeledValue('Category', candidate);
                if (/^category:/i.test(candidate)) return normalizeLabeledValue('Category', candidate);
                if (textContent && textContent.length <= 80) return textContent;
            } catch {
                // Try the next element.
            }
        }
    }

    return null;
}

async function getWebsiteUrl(page) {
    const selectors = [
        'a[data-item-id="authority"]',
        'a[data-item-id*="authority"]',
        'a[aria-label^="Website:"]',
    ];

    for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if (!await locator.count()) continue;

        try {
            const href = await locator.getAttribute('href');
            if (href && /^https?:\/\//i.test(href)) {
                return href;
            }
        } catch {
            // Try the next selector.
        }
    }

    return null;
}

async function getRating(page) {
    const possibleTexts = [];

    for (const selector of ['div[role="img"]', 'span[role="img"]']) {
        const locators = page.locator(selector);
        const count = await locators.count();

        for (let i = 0; i < Math.min(count, 5); i += 1) {
            try {
                const ariaLabel = await locators.nth(i).getAttribute('aria-label');
                if (ariaLabel) possibleTexts.push(ariaLabel);
            } catch {
                // Ignore.
            }
        }
    }

    for (const text of possibleTexts) {
        const match = text.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:stars?|star)/i);
        if (match) return Number(match[1]);
    }

    return null;
}

async function getReviewCount(page) {
    const bodyText = await page.locator('body').textContent().catch(() => '');
    const match = bodyText?.match(/([0-9,]+)\s+reviews?/i);
    if (!match) return null;
    return Number(match[1].replaceAll(',', ''));
}

async function extractEmailFromWebsite(context, websiteUrl) {
    const candidates = [websiteUrl];

    try {
        const base = new URL(websiteUrl);
        candidates.push(new URL('/contact', base).toString());
        candidates.push(new URL('/contact-us', base).toString());
        candidates.push(new URL('/about', base).toString());
    } catch {
        return null;
    }

    for (const candidateUrl of unique(candidates)) {
        const email = await extractEmailFromSinglePage(context, candidateUrl);
        if (email) return email;
    }

    return null;
}

async function extractEmailFromSinglePage(context, url) {
    const page = await context.newPage();

    try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: WEBSITE_TIMEOUT_MS });
        await page.waitForTimeout(1200);

        const pageContent = [
            await page.content().catch(() => ''),
            await page.locator('body').textContent().catch(() => ''),
        ].join('\n');

        const emails = findEmails(pageContent);
        if (emails.length) return emails[0];

        const mailtoLink = page.locator('a[href^="mailto:"]').first();
        if (await mailtoLink.count()) {
            const href = await mailtoLink.getAttribute('href');
            const mailtoMatch = href?.match(/^mailto:([^?]+)/i);
            if (mailtoMatch) return sanitizeEmail(mailtoMatch[1]);
        }
    } catch (error) {
        log.debug(`Website email extraction failed for ${url}`, { error: error.message });
    } finally {
        await page.close().catch(() => {});
    }

    return null;
}

function findEmails(text) {
    const matches = text.match(EMAIL_REGEX) ?? [];
    const normalized = unique(matches.map((email) => sanitizeEmail(email)).filter(Boolean));
    return normalized.filter((email) => !BLOCKED_EMAIL_PREFIXES.some((prefix) => email.startsWith(prefix)));
}

function sanitizeEmail(email) {
    return email
        ?.trim()
        .replace(/^mailto:/i, '')
        .replace(/[)>.,;]+$/g, '')
        .toLowerCase() || null;
}

function sanitizeGoogleMapsUrl(url) {
    try {
        const parsed = new URL(url);
        parsed.search = '';
        return parsed.toString();
    } catch {
        return url;
    }
}

function normalizeLabeledValue(label, rawValue) {
    const cleaned = cleanText(rawValue);
    if (!cleaned) return null;

    const prefixes = [`${label}:`, `${label.toLowerCase()}:`];
    for (const prefix of prefixes) {
        if (cleaned.startsWith(prefix)) {
            return cleanText(cleaned.slice(prefix.length));
        }
    }

    return cleaned;
}

function cleanText(value) {
    return value?.replace(/\s+/g, ' ').trim() || null;
}

function unique(values) {
    return Array.from(new Set(values));
}
