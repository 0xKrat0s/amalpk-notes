import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import { getSortedPosts } from "@/utils/getSortedPosts";
import { getPostUrl } from "@/utils/getPostPaths";
import config from "@/config";

/**
 * `llms.txt` — a plain-Markdown map of the site for AI agents.
 *
 * Google Search explicitly ignores this file. It is not a ranking lever.
 * It exists because ChatGPT/Claude/Perplexity/agent frameworks do fetch it when
 * reasoning about a domain, and it costs one static file.
 */
export const GET: APIRoute = async () => {
  const posts = getSortedPosts(await getCollection("posts"));
  const siteUrl = config.site.url.replace(/\/+$/, "");

  const byCollection = new Map<string, typeof posts>();

  for (const post of posts) {
    const key = post.data.collection;
    if (!byCollection.has(key)) byCollection.set(key, []);
    byCollection.get(key)!.push(post);
  }

  // Human-readable names for the internal collection keys.
  const collectionNames: Record<string, string> = {
    "android/android-fundamentals": "Android Fundamentals for Security Testers (series)",
    "android/android-security": "Android security",
    "android/burp-suite-setup": "Android tooling",
    "application-security/vulnerability-research": "Vulnerability research",
    "application-security/supply-chain-security": "Supply chain security",
    "application-security/web-security": "Web security",
    "hack-the-box/linux": "HackTheBox writeups (Linux)",
    "hack-the-box/windows": "HackTheBox writeups (Windows)",
  };

  const lines: string[] = [
    `# ${config.site.title}`,
    "",
    `> ${config.site.description}`,
    "",
    `Authored by ${config.site.author}${
      config.site.profile ? ` (${config.site.profile})` : ""
    }.`,
    "",
    `Canonical host: ${siteUrl}`,
    "",
    `Android posts pin every claim to an API level, a security patch level (SPL) and official documentation (source.android.com, developer.android.com, OWASP MASTG/MASVS). Each post is self-contained.`,
    "",
  ];

  for (const [collection, collectionPosts] of byCollection) {
    lines.push(`## ${collectionNames[collection] ?? collection}`, "");
    for (const post of collectionPosts) {
      const url = new URL(
        getPostUrl(post.id, post.filePath, config.site.lang),
        siteUrl
      ).href;
      lines.push(`- [${post.data.title}](${url}): ${post.data.description}`);
    }
    lines.push("");
  }

  lines.push(
    "## Optional",
    "",
    `- [All posts](${siteUrl}/posts/): full post index`,
    `- [Archives](${siteUrl}/archives/): chronological index`,
    `- [Directory](${siteUrl}/directory/): curated topic directory`,
    `- [Portfolio](https://amalpk.in/): author profile and portfolio`,
    ""
  );

  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
