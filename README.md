# Google Maps Contact Scraper Actor

Production-ready Apify Actor in JavaScript that searches Google Maps, extracts business listings, visits business websites, and outputs contact data to the Apify dataset.

## Features

- Accepts `searchQuery` and `maxResults` input.
- Uses Playwright to search Google Maps and paginate through listings.
- Extracts:
  - `name`
  - `address`
  - `phone`
  - `websiteUrl`
  - `email`
  - `rating`
  - `reviewCount`
  - `category`
  - `googleMapsUrl`
  - `searchQuery`
- Visits business websites to detect email addresses.
- Pushes one item per business to the default Apify dataset.
- Includes input validation, retries, deduplication, and conservative navigation logic.

## Input

```json
{
  "searchQuery": "plumbers in Melbourne",
  "maxResults": 50
}
```

## Output

```json
{
  "searchQuery": "plumbers in Melbourne",
  "name": "Example Plumbing",
  "category": "Plumber",
  "address": "123 Example St, Melbourne VIC 3000, Australia",
  "phone": "+61 3 9000 0000",
  "websiteUrl": "https://example.com",
  "email": "hello@example.com",
  "rating": 4.8,
  "reviewCount": 126,
  "googleMapsUrl": "https://www.google.com/maps/place/...",
  "scrapedAt": "2026-03-20T13:00:00.000Z"
}
```

## Local run

```bash
npm install
npm start
```

To run with Apify locally:

```bash
apify run
```

## Notes

- Google Maps markup changes over time. The Actor uses multiple selectors and fallbacks, but maintenance may still be required.
- Email extraction is heuristic-based. Some websites hide emails behind forms, scripts, or anti-bot protections.
- For larger runs in production, use residential proxies and monitor block rates.
