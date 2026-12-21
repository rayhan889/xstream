import { Tweet } from "@/types";
import { Page, Response } from "playwright";
import { createLogger } from "@/logger";
import {
  extractEmbeddedSearchResponses,
  parseTweetsFromResponse,
} from "@/engine/parser";
import { RateLimitTracker } from "./rate-limit";

const SEARCH_OPERATIONS = ["SearchTimeline", "SearchByRawQuery"];

export function isSearchGraphqlUrl(url: string): boolean {
  return (
    url.includes("/graphql/") &&
    SEARCH_OPERATIONS.some((operation) => url.includes(operation))
  );
}

export class XInterceptor {
  private isAttached: boolean = false;
  private readonly logger = createLogger("X Interceptor");

  constructor(
    private readonly onTweets: (tweets: Tweet[]) => void,
    private readonly rateLimit: RateLimitTracker,
  ) {}

  public attach(page: Page): void {
    if (this.isAttached) return;

    page.on("response", async (response) => {
      try {
        const url = response.url();

        if (
          response.request().resourceType() === "document" &&
          new URL(url).pathname === "/search"
        ) {
          await this.handleSearchDocument(response);
          return;
        }

        if (isSearchGraphqlUrl(url)) {
          this.logger.debug(
            `Intercepted GraphQL response from search: ${new URL(url).pathname}`,
          );
          const status = response.status();
          const headers = response.headers();

          this.rateLimit.update(headers, status);

          const snapshot = this.rateLimit.getSnapshot();
          if (snapshot) {
            this.logger.debug(
              `Rate limit snapshot: ${snapshot.remaining}/${snapshot.limit}, resets at ${new Date(
                snapshot.resetAt,
              ).toISOString()}`,
            );
          }

          if (status === 429) {
            this.logger.warn(
              `Rate limited (429) on SearchTimeline request: ${url}`,
            );
            return;
          }

          if (status !== 200) {
            this.logger.warn(
              `Non-200 response (${status}) from SearchTimeline request: ${url}`,
            );
            return;
          }

          const contentType = headers["content-type"] || "";
          if (!contentType.includes("application/json")) {
            return;
          }

          const body = await response.json();
          const tweets = parseTweetsFromResponse(body);

          this.onTweets(tweets);
          this.logger.debug(
            `Intercepted ${tweets.length} tweets from GraphQL response`,
          );
        }
      } catch (error) {
        this.logger.debug(`Response intercept error (non-critical): ${error}`);
      }
    });

    this.isAttached = true;
    this.logger.debug("Tweet interceptor attached to page");
  }

  private async handleSearchDocument(response: Response): Promise<void> {
    const status = response.status();
    if (status !== 200) {
      this.logger.warn(`Non-200 response (${status}) from search page`);
      return;
    }

    const bodies = extractEmbeddedSearchResponses(await response.text());
    const tweets = bodies.flatMap((body) => parseTweetsFromResponse(body));

    this.logger.debug(
      `Extracted ${tweets.length} tweets from ${bodies.length} embedded response(s)`,
    );
    if (tweets.length > 0) this.onTweets(tweets);
  }
}
