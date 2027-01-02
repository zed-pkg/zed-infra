/** The mark of zpkg.net: the same shapes and colours as `public/favicon.svg` in zed-pkg.github.io. */

/** In a box of 128 by 128. */
export const SHAPES =
  '<rect width="128" height="128" rx="28" fill="#0A0A0B"/><path d="M28 30h72v16L44 82H28L84 46H28z" fill="#FF7A1A"/><path d="M28 82h72v16H28z" fill="#8FD3F4"/>';

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">${SHAPES}</svg>`;

/** The mark drawn as images of 16, 32 and 48 pixels, for browsers and apps that ask for favicon.ico. */
const ICO =
  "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";

/** The mark at 180 pixels without round corners, because phones cut their own. */
const TOUCH =
  "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAYAAAA9zQYyAAAACXBIWXMAAFxGAABcRgEUlENBAAADX0lEQVR42u3cPWtTcRjG4c7NS5umaZqgCB3UoYu4KIKCSHGpOJSCgqJQCkHQKL4jiIPgIuIgTh3EUStuOjoJLi46uTg5uDiIIIj66OkHKKSccwj/XMP1Bc75cQi54RkbH68EpGLMQ0DQIGgQNAgaQYOgQdAgaBA0ggZBg6BB0CBoBA2CBkGDoEHQCBoEDYIGQYOgETQIGgQNggZBI2gQNAgaBA2CRtAgaBA0CBpBexAIGgQ9oLuHp+L9Spshkr0TQW/R0+PTETe7DJHsnQha0IIWtKAFLWgELWgELWhBC1rQgha0iAQtaAQtaAQtaEELWtCCFjSCFjSCFjSCFrSgBS1oQQsaQQsaQQsaQQta0ILeRH9/I9aXWgzo1YlW/LlRTNAPjzYFTXkWdtbjU28295C/X+7GlQONqFbc5aAEnUY11han428BX+XXJ1uxq11zaIZyLM1Pxpfz+X+Vv/Y7sbK34XIS5Zhr1eLl8kwhv5Wz3+Lbm1WnwChe5b/sy/ntUif3kD+fm43F3RNu21GO+W4t3pzK/6uc/SuS/QafmXSskRLUq5W4dXAqfl7N/6v8cbUdh+YmwvVRSrFvR33j8mfeIf+63on7C82YrFXDOV0K16xXN4L7XcBI8vZMO/Zsq4X70BhIBI2BRNAGkhEeSARtIElqIBG0gSSpgUTQBpKkBhJBG0iSGkgEbSBJaiARtIEEQRtIBI2BRNAGEgOJoA0kIzyQCNpAgqANJILGQCJoA4mBRNAGEgRtIBG0B2EgEbSBxEAiaAOJgUTQBhIEbSARtIHEQCJoA4mBRNAGEgRtIEHQBhJBG0gMJII2kCBoAwmCNpAwEkEbSEgmaAMJSQRtICGZoA0kJBG0gYRkgjaQkETQBhKSCNpAQlJBL/f6cfvJeiF6j5/H6qNnDOjI2QuC3qrT99biwYcfDJHsnQha0IIWtKAFLWgELWgELWhBC1rQgha0iAQtaAQtaAQtaEELWtCCFjSCFjSCFjSCFrSgBS1oQQsaQQsaQQsaQQta0ILexLGLd+Lai3cMkeydCBoEDYJG0B4CggZBg6BB0AgaBA2CBkGDoBE0CBoEDYIGQSNoEDQIGgQNgkbQIGgQNAgaBI2gQdAgaBA0CBpBg6BB0CBoEDSCBkGDoEHQjLJ/tyGAmptnFhEAAAAASUVORK5CYII=";

const bytes = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

const file = (body, type) => () =>
  new Response(body, {
    headers: {
      "cache-control": "public, max-age=86400",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": type,
      "x-content-type-options": "nosniff",
    },
  });

export const ICON_ROUTES = {
  "GET /favicon.svg": file(SVG, "image/svg+xml"),
  "GET /favicon.ico": file(bytes(ICO), "image/x-icon"),
  "GET /apple-touch-icon.png": file(bytes(TOUCH), "image/png"),
};

export const ICON_LINKS =
  '<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">';

/** The mark and the name at the top of every page. */
export const MARK = `<p class="mark"><a href="/"><svg width="32" height="32" viewBox="0 0 128 128" aria-hidden="true">${SHAPES}</svg>zpkg</a></p>`;
