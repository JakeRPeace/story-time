import { readAccountDeletionEnv } from './env.ts';
import { createAccountDeletionHandler } from './handler.ts';

Deno.serve(createAccountDeletionHandler(readAccountDeletionEnv((n) => Deno.env.get(n))));
