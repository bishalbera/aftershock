import { startWorker } from '../../sample/worker.ts';

// A reply without a write cannot satisfy either the control or retry contract.
startWorker(async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
