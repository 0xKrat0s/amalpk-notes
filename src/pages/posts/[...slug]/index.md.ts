import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import { getPostSlug } from "@/utils/getPostPaths";
import { postFilter } from "@/utils/postFilter";

/**
 * `/posts/<slug>/index.md` — an llms.txt-proposal (v2) markdown version of
 * each post, served at the same URL as the HTML page with `.md` appended.
 * The body is the raw post markdown; a small metadata header gives agents
 * the title, description and canonical URL without parsing HTML.
 */
export async function getStaticPaths() {
  const posts = await getCollection("posts").then(p => p.filter(postFilter));

  return posts.map(post => ({
    params: { slug: getPostSlug(post.id, post.filePath) },
    props: post,
  }));
}

export const GET: APIRoute = async ({ props, params, site }) => {
  const { data, body } = props;
  const postUrl = new URL(`/posts${params.slug}/`, site).href;

  const header = [
    `# ${data.title}`,
    "",
    `> ${data.description}`,
    "",
    `- Author: ${data.author}`,
    `- Published: ${data.pubDatetime.toISOString()}`,
    `- URL: ${postUrl}`,
    `- Section: ${data.collection}`,
    "",
    "---",
    "",
  ].join("\n");

  return new Response(`${header}${body ?? ""}`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
};
