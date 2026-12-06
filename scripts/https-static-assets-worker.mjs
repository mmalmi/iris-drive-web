import { shouldRedirectToHttps } from '@iris/release-tools/staticAssetsWorker';
import { directPathIsRoutable } from '../src/lib/driveEntryPath.js';

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (shouldRedirectToHttps(request, url)) {
      url.protocol = 'https:';
      url.port = '';
      return new Response(null, {
        status: 308,
        headers: { Location: url.toString(), 'Referrer-Policy': 'no-referrer' },
      });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && directPathIsRoutable(url.pathname)) {
      // The portable shell loads its assets relative to the root document.
      const location = new URL('/', url);
      location.hash = url.pathname + url.search;
      return new Response(null, {
        status: 302,
        headers: { Location: location.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
