import { double } from "./helper.js";

const count: number = 21;
const answer: number = double(count);
const credentials = { authToken: "sandbox-js-token", list: [1, 2, 3] };
if (answer !== 42) throw new Error("Unexpected answer");
