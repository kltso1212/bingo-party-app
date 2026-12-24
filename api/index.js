'use strict';

// Vercel catch-all API 函式：/api/* → vercel.json rewrite → cloud-adapter → cloud-router.handleApi()
const { runVercel } = require('../cloud-adapter');

module.exports = async function handler(req, res) {
  return runVercel(req, res);
};
