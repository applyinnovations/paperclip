#!/usr/bin/env node

import { getQuotaWindows } from "../server/quota.js";

// Keep credentials, email and raw provider errors out of diagnostics.
const result = await getQuotaWindows();
console.log(JSON.stringify({ timestamp: new Date().toISOString(), ...result }, null, 2));
if (!result.ok) process.exitCode = 1;
