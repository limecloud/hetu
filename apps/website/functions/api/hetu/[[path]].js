import { handle } from '../../../server/router.mjs';

export const onRequest = context => handle(
  context.request, context.env, task => context.waitUntil(task),
);
