# US image warming diagnostics

Use the existing image-only workflow input to warm sitemap media. The workflow uploads the CSV and Markdown summary for every run attempt that reaches the image warmer. Standalone runs write to `reports/warm-images/` by default. Use `--report-dir=...` to select an output directory or `--pass=2` to label a second invocation. Every invocation gets unique filenames.

Each CSV row describes one GET attempt, including retries. The response's CF-Ray suffix determines the colo. HIT and MISS percentages use all attempts in that colo and pass. Client timing percentiles use successful downloads. TTFB measures the time until Fetch receives headers. Total time includes consuming the response body. Fresh backend timing percentiles use successful responses with MISS, EXPIRED, BYPASS or DYNAMIC cache status.

The report shares the audit fields URL, Backend, Cache, Age, Colo and Timestamp. It uses Classification and TimingProvenance and omits the repair tool's Stage and Outcome fields. Use it to identify canonical URLs for a separate audit before considering repair.

For a small live sample from PowerShell, run from the checkout root:

    node scripts/warm-images.mjs --limit=5 --delay=1500 --report-dir=reports/us-media-sample

Example rows:

    [1/3] HIT SEA 200 64000B ttfb=17ms total=24ms backend=bunny worker(hist)=380ms bunny(hist)=27ms age=8200s /images/example-a.jpg
    [2/3] MISS SEA 200 64000B ttfb=42ms total=58ms backend=bunny worker=27ms bunny=27ms age=- /images/example-b.jpg
    [3/3] HIT SEA 200 64000B ttfb=19ms total=26ms backend=bunny-403-r2 worker(hist)=380ms bunny(hist)=27ms age=8200s WARN historical-bunny-403-r2 /images/example-c.jpg
