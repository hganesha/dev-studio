const proxy = new URLSearchParams(location.search).get("spec") === "model-proxy";
const spec = proxy ? "/api-docs/model-proxy.openapi.yaml" : "/api-docs/openapi.yaml";
document.querySelector("#notice").textContent = proxy
  ? "Read-only. The model proxy is reachable only inside its private Docker network."
  : "Try it out sends real requests to this Studio instance. Write operations can change data or start work.";

SwaggerUIBundle({
  dom_id: "#swagger-ui",
  url: spec,
  deepLinking: true,
  filter: true,
  docExpansion: "list",
  defaultModelsExpandDepth: 0,
  showExtensions: true,
  validatorUrl: null,
  queryConfigEnabled: false,
  persistAuthorization: false,
  ...(proxy && { supportedSubmitMethods: [] }),
  requestInterceptor(request) {
    const url = new URL(request.url, location.href);
    if (url.origin !== location.origin || (url.pathname !== spec && (proxy || !url.pathname.startsWith("/api/")))) {
      throw new Error("Swagger UI can only call this Studio controller.");
    }
    request.redirect = "error";
    return request;
  },
});
