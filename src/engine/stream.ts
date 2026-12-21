import { StreamConfig } from "@/schemas/stream";
import { Tweet, TweetSink } from "@/types";
import { Browser, BrowserContext, Page, Request, Response } from "playwright";
import { Logger } from "tslog";
import { createLogger } from "@/logger";
import { launchBrowser } from "./browser";
import { XInterceptor, isSearchGraphqlUrl } from "./interceptor";
import { RateLimitTracker } from "./rate-limit";

const MAX_SEEN_IDS = 10_000;
const JITTER_RATIO = 0.1;
const BACKFILL_EMPTY_LIMIT = 3;
const BACKFILL_TIMEOUT_LIMIT = 5;
const PAGE_TIMEOUT_MS = 30_000;
const SCROLL_STEPS = 5;
const SCROLL_STEP_PX = 1_500;
const SCROLL_STEP_PAUSE_MS = 150;

const toEpochSeconds = (date: Date): number =>
  Math.floor(date.getTime() / 1000);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export class XStreamer {
  private readonly streamConfig: StreamConfig;
  private readonly sink: TweetSink;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private readonly logger: Logger<Record<string, unknown>>;
  private readonly interceptor: XInterceptor;
  private readonly seenIds: Set<string> = new Set();
  private readonly abortController = new AbortController();
  private emittedCount = 0;
  private readonly rateLimit = new RateLimitTracker();
  private readonly minIntervalMs: number;
  private pageWaiter: ((emitted: number | null) => void) | null = null;

  constructor(streamConfig: StreamConfig, sink: TweetSink) {
    this.streamConfig = streamConfig;
    this.sink = sink;
    this.minIntervalMs = streamConfig.interval * 1000;
    this.logger = createLogger("XStreamer");
    this.interceptor = new XInterceptor(
      (tweets) => this.handleTweets(tweets),
      this.rateLimit,
    );
  }

  public stop(): void {
    this.abortController.abort();
    this.pageWaiter?.(null);
  }

  public async start(): Promise<void> {
    try {
      this.logger.info("Starting XStreamer...");
      const { browser, context } = await launchBrowser(this.streamConfig);
      this.browser = browser;
      this.context = context;
      this.page = await this.context.newPage();

      if (this.interceptor && this.page) {
        this.logger.debug("Attaching interceptor to the page...");
        this.interceptor.attach(this.page);
      }

      const searchUrl = this.buildSearchUrl();

      this.logger.info(`Navigating to search URL: ${searchUrl}`);
      const timelineResponse = this.waitForSearchTimeline(this.page);
      await this.page.goto(searchUrl, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });

      this.assertAuthenticated(this.page);

      const feedAppeared = await timelineResponse;

      if (!feedAppeared) {
        this.logger.error(
          "No SearchTimeline response received. The token may be invalid, X may have blocked the session, or the API may have changed.",
        );
        throw new Error(
          "Tweet feed not found. Please check your keywords and try again.",
        );
      }

      this.logger.info("Tweet feed detected. Streaming tweets...");

      if (this.hasRange()) await this.backfill(this.page);

      if (!this.abortController.signal.aborted && this.isLiveWindowOpen()) {
        await this.pollLoop(this.page);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error during streaming: ${message}`);
      throw error;
    } finally {
      await this.cleanup(this.page, this.context, this.browser);
      await this.sink.close();
      this.page = null;
      this.context = null;
      this.browser = null;
    }
  }

  private async pollLoop(page: Page): Promise<void> {
    const signal = this.abortController.signal;

    while (!signal.aborted) {
      const delay = this.nextDelay();
      this.logger.debug(`Next poll in ${delay}ms`);
      await sleep(delay, signal);
      if (signal.aborted) break;

      if (!this.isLiveWindowOpen()) {
        this.logger.info("Reached the end of the --until window. Stopping.");
        break;
      }

      await this.reloadPage(page);
    }
  }

  private async backfill(page: Page): Promise<void> {
    const signal = this.abortController.signal;
    let emptyStreak = 0;
    let timeoutStreak = 0;

    this.logger.info("Backfilling tweets in the requested date range...");
    const stopTrace = this.traceGraphql(page);

    while (!signal.aborted) {
      await sleep(this.nextDelay(), signal);
      if (signal.aborted) break;

      const nextPage = this.awaitNextPage(PAGE_TIMEOUT_MS);
      await this.scrollFeed(page);
      const emitted = await nextPage;
      if (signal.aborted) break;

      if (emitted === null) {
        timeoutStreak++;
      } else if (emitted === 0) {
        emptyStreak++;
      } else {
        emptyStreak = 0;
        timeoutStreak = 0;
      }

      if (emptyStreak >= BACKFILL_EMPTY_LIMIT) {
        this.logger.info(
          `Backfill complete: ${this.emittedCount} tweets emitted.`,
        );
        break;
      }

      if (timeoutStreak >= BACKFILL_TIMEOUT_LIMIT) {
        this.logger.warn(
          `Backfill ended early after ${timeoutStreak} pages without a response: ${this.emittedCount} tweets emitted.`,
        );
        break;
      }
    }

    stopTrace();
  }

  private async scrollFeed(page: Page): Promise<void> {
    const readPosition = () =>
      page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
        cells: document.querySelectorAll('[data-testid="cellInnerDiv"]').length,
      }));

    const before = await readPosition();
    await page.mouse.move(
      Math.round(before.width / 2),
      Math.round(before.height / 2),
    );

    for (let step = 0; step < SCROLL_STEPS; step++) {
      await page.mouse.wheel(0, SCROLL_STEP_PX);
      await page.waitForTimeout(SCROLL_STEP_PAUSE_MS);
    }

    const after = await readPosition();
    this.logger.debug(
      `Scrolled feed: scrollY ${before.scrollY} -> ${after.scrollY}, scrollHeight ${before.scrollHeight} -> ${after.scrollHeight}, cells ${before.cells} -> ${after.cells}`,
    );
  }

  private traceGraphql(page: Page): () => void {
    const isGraphqlCall = (request: Request): boolean =>
      ["xhr", "fetch"].includes(request.resourceType()) &&
      request.url().includes("/graphql/");

    const describe = (url: string): string => {
      const { host, pathname } = new URL(url);
      return `${host}${pathname}`;
    };

    const onRequest = (request: Request): void => {
      if (!isGraphqlCall(request)) return;
      this.logger.debug(
        `GraphQL request: ${request.method()} ${describe(request.url())}`,
      );
    };

    const onResponse = (response: Response): void => {
      if (!isGraphqlCall(response.request())) return;
      this.logger.debug(
        `GraphQL response: ${response.status()} ${describe(response.url())}`,
      );
    };

    page.on("request", onRequest);
    page.on("response", onResponse);

    return () => {
      page.off("request", onRequest);
      page.off("response", onResponse);
    };
  }

  private awaitNextPage(timeoutMs: number): Promise<number | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pageWaiter = null;
        resolve(null);
      }, timeoutMs);

      this.pageWaiter = (emitted) => {
        clearTimeout(timer);
        this.pageWaiter = null;
        resolve(emitted);
      };
    });
  }

  private hasRange(): boolean {
    const { since, until } = this.streamConfig;
    return since !== undefined || until !== undefined;
  }

  private isLiveWindowOpen(): boolean {
    const { until } = this.streamConfig;
    return until === undefined || Date.now() < until.getTime();
  }

  private isInRange(tweet: Tweet): boolean {
    const { since, until } = this.streamConfig;
    const postedAt = new Date(tweet.postedAt).getTime();
    if (Number.isNaN(postedAt)) return true;
    return (
      (since === undefined || postedAt >= since.getTime()) &&
      (until === undefined || postedAt < until.getTime())
    );
  }

  private nextDelay(): number {
    const base = this.rateLimit.nextDelay(this.minIntervalMs);
    return Math.round(base * (1 + Math.random() * JITTER_RATIO));
  }

  private async reloadPage(page: Page): Promise<void> {
    const timelineResponse = this.waitForSearchTimeline(page);

    await page
      .reload({ waitUntil: "domcontentloaded", timeout: 60000 })
      .catch((error) => {
        this.logger.warn(`Failed to reload search page: ${error}`);
      });

    if (!(await timelineResponse)) {
      this.logger.warn("No SearchTimeline response after reload.");
    }
  }

  private waitForSearchTimeline(page: Page): Promise<boolean> {
    return page
      .waitForResponse(
        (response) => {
          const url = response.url();
          const isSearchDocument =
            response.request().resourceType() === "document" &&
            new URL(url).pathname === "/search";
          return isSearchDocument || isSearchGraphqlUrl(url);
        },
        { timeout: 30000 },
      )
      .then(() => true)
      .catch(() => false);
  }

  private assertAuthenticated(page: Page): void {
    const url = page.url();
    if (url.includes("/login") || url.includes("/i/flow")) {
      throw new Error(
        "auth_token invalid or expired: X redirected to the login flow.",
      );
    }
  }

  private handleTweets(tweets: Tweet[]): void {
    const fresh = tweets
      .filter((tweet) => !this.seenIds.has(tweet.id))
      .sort(
        (a, b) =>
          new Date(a.postedAt).getTime() - new Date(b.postedAt).getTime(),
      );

    let emitted = 0;

    for (const tweet of fresh) {
      if (this.isMaxReached()) break;

      this.rememberSeen(tweet.id);
      if (!this.isInRange(tweet)) continue;

      this.sink.write(tweet);
      this.emittedCount++;
      emitted++;
    }

    if (this.isMaxReached()) this.stop();

    this.pageWaiter?.(emitted);
  }

  private isMaxReached(): boolean {
    const { max } = this.streamConfig;
    return max !== undefined && this.emittedCount >= max;
  }

  private rememberSeen(id: string): void {
    if (this.seenIds.size >= MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
    this.seenIds.add(id);
  }

  private buildSearchUrl(): string {
    const { keywords, lang, since, until } = this.streamConfig;
    const query = [
      keywords,
      lang && `lang:${lang}`,
      since && `since_time:${toEpochSeconds(since)}`,
      until && `until_time:${toEpochSeconds(until)}`,
    ]
      .filter(Boolean)
      .join(" ");
    const encoded = encodeURIComponent(query);
    return `https://x.com/search?q=${encoded}&src=typed_query&f=live`;
  }

  private async cleanup(
    page: Page | null,
    context: BrowserContext | null,
    browser: Browser | null,
  ): Promise<void> {
    this.logger.info("Cleaning up resources...");

    try {
      if (page) await page.close().catch(() => {});
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    } catch (error) {
      this.logger.error(`Error during cleanup: ${error}`);
    }
  }
}
