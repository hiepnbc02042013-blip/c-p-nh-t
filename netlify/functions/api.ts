import serverless from 'serverless-http';
import { createApiApp } from '../../server/createApiApp.ts';

const app = createApiApp();

const baseHandler = serverless(app, {
  binary: ['image/*', 'application/pdf', 'application/octet-stream', 'multipart/form-data'],
});

export const handler = async (event: unknown, context: { callbackWaitsForEmptyEventLoop?: boolean }) => {
  if (context && typeof context === 'object') {
    context.callbackWaitsForEmptyEventLoop = false;
  }
  return baseHandler(event as never, context as never);
};
