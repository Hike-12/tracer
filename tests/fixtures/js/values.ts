const payload = { cookie: "fixture-cookie-value", amounts: [NaN, Infinity, undefined] };
const echoed = payload.cookie;
export { payload, echoed };
