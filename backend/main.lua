local logger = require("logger")
local millennium = require("millennium")

-- All the work happens in the frontend; the backend only has to report ready.

local function on_load()
  millennium.ready()
  logger:info("family-owner backend loaded")
end

local function on_frontend_loaded() end

return {
  on_load = on_load,
  on_frontend_loaded = on_frontend_loaded,
}
