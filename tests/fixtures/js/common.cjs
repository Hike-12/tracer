if (require.main !== module) throw new Error("Expected the main module");
const { answer } = require("./answer.cjs");
const result = answer + 1;
