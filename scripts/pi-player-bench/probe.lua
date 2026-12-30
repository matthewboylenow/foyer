-- Loaded into mpv by bench.sh. Puts the text picture over the video, lets the
-- picture settle, then counts late and dropped frames and writes them as JSON.
local utils = require 'mp.utils'
local o = { overlay = '', w = 0, h = 0, seconds = 60, warmup = 5, out = '' }
require('mp.options').read_options(o, 'probe')

local counters = { 'frame-drop-count', 'decoder-frame-drop-count', 'vo-delayed-frame-count', 'mistimed-frame-count' }
local base, shown, started = {}, false, false

local function place()
  if o.overlay == '' then return end
  local ow, oh = mp.get_property_number('osd-width', 0), mp.get_property_number('osd-height', 0)
  if ow <= 0 or oh <= 0 then return end
  -- Raw premultiplied BGRA. Centred; the sizes match when the output is 1080p.
  -- Success returns no value and no error.
  local _, err = mp.command_native({ name = 'overlay-add', id = 0, x = math.floor((ow - o.w) / 2), y = math.floor((oh - o.h) / 2),
    file = o.overlay, offset = 0, fmt = 'bgra', w = o.w, h = o.h, stride = o.w * 4 })
  shown = err == nil
  if not shown then mp.msg.error('text picture: ' .. tostring(err)) end
end
mp.observe_property('osd-width', 'number', place)
mp.observe_property('osd-height', 'number', place)

-- 0 for anything missing or not a number (jitter can be NaN), or JSON fails.
local function num(p)
  local v = mp.get_property_number(p, 0)
  if v ~= v or v == math.huge or v == -math.huge then return 0 end
  return v
end

local loops, last = 0, 0
mp.observe_property('time-pos', 'number', function(_, t)
  if not t then return end
  if t < last - 1 and started then loops = loops + 1 end
  last = t
end)

local function finish()
  local r = {
    hwdec = mp.get_property('hwdec-current', 'no'),
    interop = mp.get_property('hwdec-interop', ''),
    decoder = mp.get_property('video-codec', ''),
    vo = mp.get_property('current-vo', ''),
    video = string.format('%dx%d', num('video-params/w'), num('video-params/h')),
    output = string.format('%dx%d', num('osd-width'), num('osd-height')),
    video_fps = num('container-fps'),
    display_fps = num('display-fps'),
    vsync_jitter = num('vsync-jitter'),
    seconds = o.seconds, loops = loops, text_shown = shown,
  }
  for _, c in ipairs(counters) do r[(c:gsub('-', '_'))] = num(c) - (base[c] or 0) end
  local text, err = utils.format_json(r)
  local f = io.open(o.out, 'w')
  if f then f:write(text or string.format('{"error":%q}', tostring(err))); f:close() end
  mp.command('quit 0')
end

mp.register_event('playback-restart', function()
  if started then return end
  started = true
  place()
  mp.add_timeout(o.warmup, function()
    for _, c in ipairs(counters) do base[c] = num(c) end
    loops = 0
    mp.add_timeout(o.seconds, finish)
  end)
end)
