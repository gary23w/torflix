-- SPDX-License-Identifier: MIT OR Apache-2.0
local http = require("http")
local device = require("device")

local function send(command)
    local address = (settings.address or ""):gsub("/+$", "")
    local token = settings.token or ""
    if not address:match("^http://%d+%.%d+%.%d+%.%d+:%d+$") or #token ~= 64 or not token:match("^%x+$") then
        device.toast("Enter the Torflix player address and pairing key in the remote settings.")
        return
    end
    http.request({
        method = "post",
        url = address .. "/api/command/" .. command,
        headers = { Authorization = "Bearer " .. token },
        content = ""
    }, function(err, response)
        if err or not response then
            device.toast("The Torflix player could not be reached.")
        elseif tonumber(response.status) == 401 then
            device.toast("Pair with Torflix again and update the key.")
        elseif tonumber(response.status) ~= 200 then
            device.toast("This action is unavailable on the player.")
        end
    end)
end

for _, name in ipairs({ "up", "down", "left", "right", "select", "back", "browse", "playPause", "rewind10", "forward10", "volumeDown", "volumeUp", "audioTracks", "subtitles" }) do
    local command = name
    actions[command] = function() send(command) end
end
