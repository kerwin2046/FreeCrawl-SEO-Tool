import { startServer } from './app.js';

const token = process.env.SEO_SIDECAR_TOKEN ?? '';
if (token.trim() === '') {
  console.error('SEO_SIDECAR_TOKEN is required');
  process.exit(1);
}

for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
  delete process.env[name];
}
process.env.NO_PROXY = '*';
process.env.no_proxy = '*';

try {
  const server = startServer({
    token,
    dataDir: process.env.SEO_DATA_DIR || '/var/lib/axon-seo',
  });
  server.on('error', () => {
    console.error('seo sidecar failed to start');
    process.exit(1);
  });
  server.on('listening', () => {
    console.log('listening');
  });
} catch {
  console.error('seo sidecar failed to start');
  process.exit(1);
}
