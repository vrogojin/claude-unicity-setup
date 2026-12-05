// child process for the answer-lock tests: argv = project answerFile owner -> publishes an answer as `owner` (quarantine + create-once, one locked step)
import { publishAnswerOnce } from '../../lib/a2a-bridge-lib.mjs';
const [project, file, owner] = process.argv.slice(2);
console.log(JSON.stringify({ created: publishAnswerOnce(file, project, JSON.stringify({ text: `by-${owner}`, owner, epoch: 2 }), () => true) }));
