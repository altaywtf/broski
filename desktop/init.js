// Managed by broski setup
"use strict";

const plugin = require("@opencode/plugin");
const open = require("./open");

module.exports = plugin.defineWindow((ctx) => {
    const services = {
        Server: ctx.GetService("Server"),
        Servers: ctx.GetService("Servers"),
        Tabs: ctx.GetService("Tabs"),
        Toast: ctx.GetService("Toast"),
    };
    ctx.AddLinkHandler(open.createLinkHandler(services));
});
