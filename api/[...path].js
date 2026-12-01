const { routeApi } = require("../server");

module.exports = async function apiHandler(req, res) {
  return routeApi(req, res);
};
