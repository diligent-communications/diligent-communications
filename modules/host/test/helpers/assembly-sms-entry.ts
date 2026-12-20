import { gmailReader } from '../../../sources/src/reader.ts';
import { program } from '../../src/worker.ts';
import { simulate, simulatedPhone, SIMULATED_PHONE_PATH } from './assembly-sms.ts';

const app = program(gmailReader, undefined, undefined, undefined, simulate);

export default {
  fetch(request, env, ctx) {
    return new URL(request.url).pathname === SIMULATED_PHONE_PATH ? simulatedPhone(request, env) : app.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
