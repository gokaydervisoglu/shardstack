// Written by "shardstack init". shardstack runs each shard with this file; run your suite as usual with
// playwright.config.ts.
import base from './playwright.config';
import { shardConfig } from 'shardstack/playwright';

export default shardConfig(base);
