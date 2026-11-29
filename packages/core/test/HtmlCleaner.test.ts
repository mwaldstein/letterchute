import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
  EMAIL_CLIENT_USER_AGENT,
  extractTrackingPixelUrls,
  fetchTrackingPixels,
  stripEmailWrapperFormatting,
} from "@letterchute/core";

describe("HtmlCleaner", () => {
  describe("stripEmailWrapperFormatting", () => {
    it("strips document shell, style blocks, MSO comments, hidden text preheaders, and fixed-width layout tables", () => {
      const newsletterHtml = `<!DOCTYPE html>
      <html>
        <head>
          <style>.row { width: 580px; }</style>
          <!--[if mso]><style>table { border-collapse: collapse; }</style><![endif]-->
        </head>
        <body style="background-color:#efefee;margin:0;padding:0">
          <div style="display:none;max-height:0;overflow:hidden">Preheader text &zwnj;&nbsp;</div>
          <div style="display:none!important;max-height:1px;width:1px"><img src="https://track.example.com/open.gif" width="1" height="1" alt="" /></div>
          <table width="100%" align="center" border="0" cellpadding="0" cellspacing="0" style="max-width:580px;width:100%">
            <tbody>
              <tr>
                <td>
                  <table role="presentation" width="550" style="width:550px;margin:0 auto">
                    <tr>
                      <td></td>
                      <td class="content" width="550" style="max-width:550px;font-size:16px">
                        <!--[if mso]><table width="550"><tr><td><![endif]-->
                        <h1>Harbor Dispatch</h1>
                        <p>Hello <a href="https://links.example.com/click/123">readers</a>.</p>
                        <!--[if mso]></td></tr></table><![endif]-->
                      </td>
                      <td></td>
                    </tr>
                  </table>
                </td>
              </tr>
            </tbody>
          </table>
        </body>
      </html>`;

      const cleaned = stripEmailWrapperFormatting(newsletterHtml);

      expect(cleaned).not.toContain("<!DOCTYPE");
      expect(cleaned).not.toContain("<style");
      expect(cleaned).not.toContain("[if mso]");
      expect(cleaned).not.toContain("Preheader text");
      expect(cleaned).not.toContain("max-width:580px");
      expect(cleaned).not.toContain("width:550px");
      expect(cleaned).not.toContain('width="550"');
      expect(cleaned).not.toContain("<table");

      // Preserves actual article content, links, and tracking pixel <img>
      expect(cleaned).toContain("<h1>Harbor Dispatch</h1>");
      expect(cleaned).toContain('href="https://links.example.com/click/123"');
      expect(cleaned).toContain("https://track.example.com/open.gif");
    });

    it("preserves semantic data tables with <th> and multi-column content tables", () => {
      const html = `<!doctype html><html><body>
        <table>
          <thead><tr><th>Metric</th><th>Value</th></tr></thead>
          <tbody><tr><td>Latency</td><td>12ms</td></tr></tbody>
        </table>
        <table>
          <tr><td>Left column</td><td>Right column</td></tr>
        </table>
      </body></html>`;

      const cleaned = stripEmailWrapperFormatting(html);
      expect(cleaned).toContain("<th>Metric</th>");
      expect(cleaned).toContain("<td>12ms</td>");
      expect(cleaned).toContain("<td>Left column</td>");
      expect(cleaned).toContain("<td>Right column</td>");
    });

    it("handles duplicate <head> tags (e.g. Beehiiv newsletters) without losing body content", () => {
      const beehiivHtml = `<!DOCTYPE html><html><head></head><head><style>body{width:600px}</style></head><body><table width="600"><tr><td><p>Beehiiv content</p><img src="https://93.184.216.34/open.gif" width="1" height="1" /></td></tr></table></body></html>`;
      const cleaned = stripEmailWrapperFormatting(beehiivHtml);
      expect(cleaned).toContain("<p>Beehiiv content</p>");
      expect(cleaned).not.toContain("<table");
      expect(extractTrackingPixelUrls(beehiivHtml)).toEqual([
        "https://93.184.216.34/open.gif",
      ]);
    });
  });

  describe("extractTrackingPixelUrls", () => {
    it("extracts deduplicated 1x1 pixel HTTP(S) URLs and ignores normal images", () => {
      const html = `
        <img src="https://93.184.216.34/open1.gif" width="1" height="1" />
        <img src="https://93.184.216.34/open1.gif" width="1" height="1" />
        <img src="https://93.184.216.34/open2.png" style="width:1px;height:1px" />
        <img src="https://93.184.216.34/hero.jpg" width="600" height="400" />
        <img src="/files/abc/local.png" width="1" height="1" />
      `;
      expect(extractTrackingPixelUrls(html)).toEqual([
        "https://93.184.216.34/open1.gif",
        "https://93.184.216.34/open2.png",
      ]);
    });
  });

  describe("fetchTrackingPixels", () => {
    it("fetches public tracking pixel URLs with an email-client User-Agent and blocks private/SSRF targets", async () => {
      const seen: Array<{ url: string; ua: string | undefined }> = [];
      const mockClient = HttpClient.make((request) => {
        seen.push({
          url: request.url,
          ua: request.headers["user-agent"],
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
        );
      });

      await Effect.runPromise(
        fetchTrackingPixels({
          urls: [
            "https://93.184.216.34/pixel.gif",
            "http://127.0.0.1/secret",
            "http://169.254.169.254/latest/meta-data",
            "http://localhost/internal",
            "https://newsletters.example.test/loop",
          ],
          ownHostname: "newsletters.example.test",
          httpClient: mockClient,
        }),
      );

      expect(seen).toEqual([
        {
          url: "https://93.184.216.34/pixel.gif",
          ua: EMAIL_CLIENT_USER_AGENT,
        },
      ]);
    });
  });
});
