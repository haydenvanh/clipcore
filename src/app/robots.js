export default function robots() {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/dashboard", "/billing", "/videos/", "/clips/"] },
    sitemap: "https://useclipcore.com/sitemap.xml",
  };
}
