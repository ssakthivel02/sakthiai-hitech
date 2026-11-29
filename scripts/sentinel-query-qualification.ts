import { parseArgs } from 'node:util';
import { runQueryQualification } from '../server/sentinel/qualification/queryRunner';

const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'evidence-dir': { type: 'string' }, profile: { type: 'string' }, 'weight-receipt': { type: 'string' }, scenario: { type: 'string' } } });
if (values.help) console.log('Operator-only synthetic query qualification. Required: --evidence-dir NEW_DIRECTORY --profile FROZEN_PROFILE_JSON --weight-receipt PINNED_WEIGHT_RECEIPT_JSON. Optional --scenario dependency-rate-limit (default application-quota). Set LOCAL_LLM_API_URL/LOCAL_LLM_MODEL and TEST_DATABASE_URL to existing disposable loopback services. No paid API, download, production deployment or existing evidence overwrite.');
else if (values.scenario && !['application-quota', 'dependency-rate-limit'].includes(values.scenario)) { console.error('QUALIFICATION_SCENARIO'); process.exitCode = 1; }
else if (!values['evidence-dir'] || !values.profile || !values['weight-receipt']) { console.error('QUALIFICATION_ARGUMENTS_REQUIRED: use --help'); process.exitCode = 1; }
else runQueryQualification({ evidenceDir: values['evidence-dir'], profileFile: values.profile, weightReceiptFile: values['weight-receipt'], scenario: values.scenario as 'application-quota' | 'dependency-rate-limit' | undefined }).catch(error => { console.error('QUALIFICATION_FAILED:', error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'inspect retained evidence; no readiness claimed'); process.exitCode = 1; });
