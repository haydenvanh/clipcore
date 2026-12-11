export default function sitemap() {
  return ["/", "/pricing", "/terms", "/privacy"].map((path) => ({ url: `https://useclipcore.com${path}` }));
}
