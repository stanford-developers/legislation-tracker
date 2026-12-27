#!/usr/bin/env ruby
# frozen_string_literal: true

# Refreshes the bill data for each tracker from the LegiScan API.
#
#   ruby script/update.rb                  # the current sessions
#   ruby script/update.rb california-2025  # one tracker, current or past
#   ruby script/update.rb --force ...      # skip the refresh limit
#   ruby script/update.rb --retag          # redo topics and titles, from the cache
#   ruby script/update.rb --retag --summaries   # fetch official summaries first
#
# LegiScan caps the account's total requests, so each tracker refreshes at
# most once every `refresh_days` (its settings; 7 if unset) days, with last
# runs kept in .legiscan-cache/runs.json; asking sooner skips it. Past sessions are finished, so a bare run leaves
# them alone: name one to refresh it.
#
# Each tracker's settings (which legislature and session, what counts as an AI
# bill, hand corrections, how that legislature words each step) live in
# script/trackers/<name>.yml. Its bills are written to _data/<name>/bills.yml,
# which is committed: GitHub Pages can't fetch at build time, and the key must
# never reach the browser.
#
# The API key is read from .env (copy .env.example); a LEGISCAN_API_KEY set in
# the environment wins. A free key comes from https://legiscan.com/legiscan.
#
# Each bill's record is cached in .legiscan-cache/ under its change hash, so a
# re-run only downloads bills that changed, as LegiScan asks. Delete the
# folder to force a full refresh.
#
# Standard library only, so this runs with plain `ruby` (plus the `unzip`
# command, for California's bulk downloads).

require "net/http"
require "uri"
require "json"
require "yaml"
require "fileutils"
require "date"
require "cgi"
require "open3"

ROOT = File.expand_path("..", __dir__)
TRACKER_DIR = File.join(ROOT, "script", "trackers")
CACHE_DIR = File.join(ROOT, ".legiscan-cache")
API = "https://api.legiscan.com/"

ENV_FILE = File.join(ROOT, ".env")
if File.exist?(ENV_FILE)
  File.foreach(ENV_FILE) do |line|
    next if line.strip.empty? || line.lstrip.start_with?("#")

    name, value = line.split("=", 2)
    next if value.nil?

    ENV[name.strip.delete_prefix("export ").strip] ||= value.strip.delete_prefix('"').delete_suffix('"')
                                                           .delete_prefix("'").delete_suffix("'")
  end
end

# --retag reapplies script/topics.yml to the bills already fetched, reading
# the cached records: no LegiScan requests, no key, no weekly limit.
RETAG = !ARGV.delete("--retag").nil?
KEY = ENV.fetch("LEGISCAN_API_KEY", "").strip
abort "No LegiScan key. Copy .env.example to .env and fill in LEGISCAN_API_KEY." if KEY.empty? && !RETAG

class TrackerError < StandardError; end
# A session LegiScan doesn't list yet, or that has no bills yet (a new
# Congress before it convenes):
# skipped, not a failure.
class SessionNotStarted < TrackerError; end

# The topics, shared by every tracker: name => { description, keywords }.
# Each topic's keywords are regexes matched against a bill's title and
# summary (see "Topics" below). Hand tags in _data/<tracker>/topics.yml go on
# top.
TOPICS = YAML.load_file(File.join(ROOT, "script", "topics.yml"))
TOPIC_RULES = TOPICS.to_h { |name, t| [name, Regexp.new(Array(t["keywords"]).join("|"), Regexp::IGNORECASE)] }
# --summaries (with --retag) fetches official summaries for the bills already
# fetched, which a refresh does on its own; see "Official summaries".
FETCH_SUMMARIES = !ARGV.delete("--summaries").nil?
CONGRESS_KEY = ENV.fetch("CONGRESS_API_KEY", "").strip

DEFAULT_REFRESH_DAYS = 7
RUNS_FILE = File.join(CACHE_DIR, "runs.json")
FORCE = !ARGV.delete("--force").nil?
$requests = 0

def api(op, params = {})
  $requests += 1
  uri = URI(API)
  uri.query = URI.encode_www_form({ key: KEY, op: op }.merge(params))
  response = Net::HTTP.get_response(uri)
  raise TrackerError, "LegiScan #{op} failed: HTTP #{response.code}" unless response.is_a?(Net::HTTPSuccess)

  body = JSON.parse(response.body)
  # Never echo the URL: it carries the key.
  raise TrackerError, "LegiScan #{op} failed: #{body.dig("alert", "message").to_s.sub(KEY, "[key]")}" if body["status"] != "OK"

  body
end

def bill_record(id, change_hash)
  FileUtils.mkdir_p(CACHE_DIR)
  path = File.join(CACHE_DIR, "#{id}.json")
  if File.exist?(path)
    cached = JSON.parse(File.read(path))
    return cached if cached["change_hash"] == change_hash
  end

  bill = api("getBill", id: id)["bill"]
  File.write(path, JSON.generate(bill))
  bill
end

def normalize(numbers)
  Array(numbers).map { |n| n.to_s.upcase.delete(" -") }
end

def pattern(source)
  source && Regexp.new(source.to_s, Regexp::IGNORECASE)
end

# --- How far each bill got -------------------------------------------------
#
# The pages draw the path a bill takes through any two-house legislature:
# committee and floor in the chamber where it was introduced, the same in the
# second chamber, then the executive. `stage` is the furthest step reached:
#
#   0 introduced, not yet sent to a committee
#   1 in committee, house of origin
#   2 on the floor, house of origin
#   3 in committee, second house
#   4 on the floor, second house
#   5 passed both houses — on the executive's desk
#   6 signed
#   7 vetoed
#
# LegiScan's `progress` events cover the big steps (passed a chamber,
# enrolled, signed, vetoed). Committee referrals and arrival on the floor come
# from the chamber of each history entry and the legislature's own wording,
# set per tracker under `actions`.

def stage_of(bill, act, holding)
  origin = bill["body"]
  events = bill.fetch("progress", []).map { |p| p["event"].to_i }
  history = bill.fetch("history", [])
  in_origin = history.select { |h| h["chamber"] == origin }
  in_second = history.reject { |h| h["chamber"] == origin }
  referrals = bill.fetch("referrals", [])
  said = ->(entries, key) { act[key] && entries.any? { |h| h["action"] =~ act[key] } }

  return 7 if events.include?(5) || said.(history, :vetoed)
  return 6 if events.include?(4) || events.include?(8) || said.(history, :signed)
  return 5 if events.include?(3) || said.(history, :enrolled)
  return 4 if said.(in_second, :floor)
  # Passing the house of origin (engrossment) puts a bill in the second house
  # even before it is referred there.
  return 3 if events.include?(2) || said.(in_origin, :passed) ||
              referrals.any? { |r| r["chamber"] != origin } || !in_second.empty?
  return 2 if said.(in_origin, :floor)
  return 1 if referrals.any? { |r| !holding.include?(r["name"]) } ||
              in_origin.any? { |h| h["action"] =~ /referred to/i && holding.none? { |c| h["action"].include?(c) } }

  0
end

# --- How it moved --------------------------------------------------------------
#
# Every recorded vote, and the actions that decided a bill's course, in date
# order, each placed on the path the page draws (`step`):
#
#   0 introduced   1 committee, origin   2 floor, origin
#   3 committee, second house   4 floor, second house
#   5 back in the origin for concurrence   6 the executive
#
# All text is quoted from LegiScan as it comes, less the brackets it puts
# around committee names: a roll call's description and tally, or a history
# entry's action. Votes by fewer than FLOOR_MIN
# members are committee votes. California's largest committee has 16
# members and its smaller house 40.

FLOOR_MIN = 30
# The floor votes that pass a bill or settle its final text. Others (on
# amendments, cloture, motions to recommit or instruct) are marked `minor`.
DECISIVE = /passage|pass the bill|third reading|3rd reading|concurrence|concur in|conference report/i
KEY_ACTIONS = Regexp.union(
  /suspense file/i, /held (in committee|under submission|at desk)/i, /\bdied\b/i, /failed passage/i,
  /reconsideration granted/i, /vetoed/i, /approved by (the )?governor/i, /chaptered by/i,
  /enrolled and presented/i, /presented to (the )?president/i, /signed by (the )?president/i,
  /became public law/i, /(passed|agreed to).*(voice vote|unanimous consent|without objection)/i,
  /ordered to be reported/i
)

def timeline(bill, act)
  origin = bill["body"]
  history = bill.fetch("history", [])
  votes = bill.fetch("votes", [])
  floor_vote = ->(v) { v["total"].to_i >= FLOOR_MIN }
  # When the bill first passed each house: a passing floor vote, or the
  # legislature saying so.
  passed = {}
  decisive = ->(v) { floor_vote.(v) && v["desc"].to_s =~ DECISIVE }
  votes.select { |v| decisive.(v) && v["passed"].to_i == 1 }.each { |v| passed[v["chamber"]] ||= v["date"] }
  history.each do |h|
    passed[h["chamber"]] ||= h["date"] if (act[:passed] && h["action"] =~ act[:passed]) ||
                                          h["action"] =~ /\bpassed (house|senate)\b/i
  end
  step = lambda do |chamber, date, floor|
    next 6 if chamber.to_s.empty?
    next(floor ? 2 : 1) if chamber == origin && (passed[origin].nil? || date <= passed[origin])
    next 5 if chamber == origin
    floor ? 4 : 3
  end

  events = votes.map do |v|
    floor = floor_vote.(v)
    {
      "date" => v["date"], "step" => step.(v["chamber"], v["date"], floor),
      "text" => v["desc"].to_s.delete("[]").strip, "yea" => v["yea"].to_i, "nay" => v["nay"].to_i,
      "nv" => v["nv"].to_i, "absent" => v["absent"].to_i, "passed" => v["passed"].to_i == 1,
      "minor" => floor && !decisive.(v) ? true : nil,
      "url" => v["state_link"].to_s.empty? ? v["url"] : v["state_link"]
    }.compact
  end
  first = history.first
  events << { "date" => first["date"], "step" => 0, "text" => first["action"] } if first
  history.drop(1).each do |h|
    next unless h["action"] =~ KEY_ACTIONS
    # A roll call already shows this; the action only repeats its tally.
    next if h["action"] =~ /\(ayes \d+|yeas and nays|roll no/i

    floor = (act[:floor] && h["action"] =~ act[:floor]) ||
            (h["action"] =~ /\b(passed|agreed to)\b/i && h["action"] !~ /reported|committee/i) ||
            (passed[h["chamber"]] && h["date"] >= passed[h["chamber"]])
    s = step.(h["chamber"], h["date"], floor)
    # A roll call that day already tells it.
    next if events.any? { |e| e["yea"] && e["date"] == h["date"] && e["step"] == s }
    events << { "date" => h["date"], "step" => s, "text" => h["action"] }
  end
  # A bill that stopped: end on what last happened to it.
  last = history.last
  if last && events.none? { |e| e["date"] == last["date"] && e["text"] == last["action"] }
    ch = last["chamber"]
    events << { "date" => last["date"], "step" => step.(ch, last["date"], passed[ch] && last["date"] >= passed[ch]),
                "text" => last["action"], "last" => true }
  end
  events.each_with_index.sort_by { |e, i| [e["date"], e["step"], i] }.map(&:first)
end

# --- One tracker -----------------------------------------------------------

# --- Short titles ------------------------------------------------------------
#
# LegiScan titles a federal bill with every short title in it, run together:
# "TAKE IT DOWN Act Tools to Address Known Exploitation … Act", or for a
# package like the NDAA, dozens of acts. Split them apart, show one, and list
# the AI-related acts folded into a package.

ACT = /\S.*?\bAct\b(?: of \d{4}| for Fiscal Year \d{4})?(?=\s|\z)/

def short_titles(title)
  title = title.squeeze(" ").strip
  parts = title.scan(ACT).map(&:strip)
  # Only a title made entirely of short titles is split: "Earth Act to Stop
  # Climate Pollution by 2030" is one title that happens to contain "Act".
  parts.join(" ") == title ? parts : [title]
end

# "TAG Act" abbreviates "Transparent Automated Governance Act": its capitals
# appear, in order, among the initials of the longer title.
def acronym_pair?(a, b)
  short, long = [a, b].sort_by(&:length)
  caps = ->(w) { w.delete(".–—-") =~ /\A[A-Z]{2,}\z/ }
  letters = short.split.select(&caps).join.delete(".–—-").chars
  return false if letters.empty?

  # An all-caps word in the long title counts in full ("AI Leadership To …").
  initials = long.split(/[\s\-–—]+/).map { |w| caps.(w) ? w.delete(".–—-") : w[/[[:alnum:]]/].to_s }.join.upcase
  i = 0
  initials.each_char { |c| i += 1 if i < letters.size && c == letters[i] }
  return true if i == letters.size

  # Loosely built acronyms ("SAFE CROSS Act" for "Study on AI For Enhanced
  # Crossing Safety Act"): an acronym other than "AI" that starts with the
  # long title's first letter.
  letters.join.sub(/\AAI(?=..)/, "").length >= 3 && letters.first == long[/[[:alnum:]]/].to_s.upcase
end

# The title to show, and the AI-related acts a package also carries.
def display_title(raw, ai, override)
  parts = short_titles(raw.to_s.strip)
  pair = parts.size >= 2 && acronym_pair?(parts[0], parts[1])
  shown = override || (pair ? parts.first(2).min_by(&:length) : parts.first)
  covered = pair ? parts.first(2) : parts.first(1)
  includes = (parts - covered).select { |t| t =~ ai }.reject { |t| t == shown || acronym_pair?(shown, t) }
  # Drop the long form of an included acronym pair.
  includes = includes.reject { |t| includes.any? { |o| o != t && o.length < t.length && acronym_pair?(o, t) } }
  [shown, includes]
end

# --- Topics ------------------------------------------------------------------
#
# A bill gets every topic whose keywords match its title or LegiScan summary.
# LegiScan's subject terms are left out: they are broad policy areas
# ("Government operations and politics") that tagged too much. A bill that
# matches nothing is matched again on the official summary's "This bill
# would ..." paragraph, where there is one (see "Official summaries"); used
# for every bill, that longer text tags far too much.

def keyword_topics(bill)
  text = "#{bill["title"].to_s.strip} #{bill["description"].to_s.strip}"
  topics = TOPIC_RULES.select { |_, rule| rule.match?(text) }.keys
  return topics unless topics.empty? && bill["official_summary"]

  lead = bill["official_summary"]["text"].to_s.split(/\n\n/).find { |p| p =~ /\AThis (bill|act)\b/ }.to_s
  TOPIC_RULES.select { |_, rule| rule.match?(lead) }.keys
end

# --- Official summaries ------------------------------------------------------
#
# LegiScan's summary of a California bill is one line ("An act to add Section
# 22757 to the Business and Professions Code, relating to artificial
# intelligence"), and of a federal bill its long title. For a bill those leave
# with no topic, the keywords are tried on the official summary, fetched from
# public bulk data (not by scraping bill pages) and kept in
# _data/<tracker>/summaries.yml:
#
#   California: the Legislative Counsel's Digest of each bill's latest
#   version, from the Legislature's downloads site. Each run reads the week's
#   daily files (a few hundred KB); a bill not in them that has no digest yet
#   is looked up in the full session file (hundreds of MB), at most weekly.
#
#   Congress: the Congressional Research Service summary, from the
#   congress.gov API (optional: needs CONGRESS_API_KEY, free from
#   api.data.gov). A bill
#   is checked when LegiScan says it changed, or weekly while it has none,
#   since CRS summaries trail introduction by weeks.
#
# A refresh fetches them for the bills it pulls; `--retag --summaries` fetches
# them for the bills already fetched. Downloads are kept in
# .legiscan-cache/leginfo/ for the day.

LEGINFO = "https://downloads.leginfo.legislature.ca.gov/"
LEGINFO_DIR = File.join(CACHE_DIR, "leginfo")
CONGRESS_API = "https://api.congress.gov/v3/bill"
CONGRESS_TYPES = { "HB" => "hr", "SB" => "s", "HJR" => "hjres", "SJR" => "sjres",
                   "HR" => "hres", "SR" => "sres", "HCR" => "hconres", "SCR" => "sconres" }.freeze
RECHECK_DAYS = 7

# Kept in _data so each bill's page can quote it (see _layouts/bill.html).
def summary_path(name)
  File.join(ROOT, "_data", name, "summaries.yml")
end

def load_summaries(name)
  path = summary_path(name)
  File.exist?(path) ? (YAML.load_file(path) || {}) : {}
end

def save_summaries(name, summaries)
  FileUtils.mkdir_p(File.dirname(summary_path(name)))
  header = <<~YAML
    # Official summaries of the #{name} bills, quoted whole on each bill's page,
    # and whose keywords tag a bill its title and summary leave with no topic.
    # Fetched by script/update.rb (see "Official summaries" there); don't edit
    # by hand.
  YAML
  sorted = summaries.sort_by { |n, _| [n[/\A\D+/], n[/\d+/].to_i] }.to_h
  File.write(summary_path(name), header + sorted.to_yaml(line_width: -1))
end

# A CRS summary's HTML as plain text: a blank line between paragraphs, and a
# bulleted list kept as one block, each item on its own line after "- " (the
# bill page draws that block as a list).
def plain_text(html)
  # Inline tags (bold, links) vanish; any other tag is a word break.
  clean = lambda do |t|
    t = t.gsub(%r{</?(?:b|i|em|strong|a|span|u|sup|sub)\b[^>]*>}i, "").gsub(/<[^>]+>/, " ").gsub("&nbsp;", " ")
    CGI.unescapeHTML(t).gsub(/[[:space:]]+/, " ").strip
  end
  blocks = html.to_s.scan(%r{<p\b[^>]*>(.*?)</p>|<ul\b[^>]*>(.*?)</ul>}m).map do |para, list|
    next clean.(para) if para

    list.scan(%r{<li\b[^>]*>(.*?)</li>}m).map { |(item)| clean.(item) }.reject(&:empty?).map { |item| "- #{item}" }.join("\n")
  end
  blocks = [clean.(html.to_s)] if blocks.empty?
  blocks.reject(&:empty?).join("\n\n")
end

def recheck?(entry)
  entry.nil? || (entry["text"].nil? && Date.parse(entry["checked"].to_s) <= Date.today - RECHECK_DAYS)
rescue Date::Error
  true
end

# Saves a URL to `path`, reusing a copy fetched in the last 20 hours. False
# if the server has no such file.
def download(url, path, quiet: false)
  return true if File.exist?(path) && File.mtime(path) > Time.now - (20 * 3600)

  FileUtils.mkdir_p(File.dirname(path))
  uri = URI(url)
  print "Downloading #{url} ..." unless quiet
  Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", read_timeout: 600) do |http|
    http.request_get(uri.request_uri, "User-Agent" => "legislation-tracker") do |res|
      unless res.is_a?(Net::HTTPSuccess)
        puts " HTTP #{res.code}" unless quiet
        return false
      end
      File.open("#{path}.part", "wb") { |f| res.read_body { |chunk| f.write(chunk) } }
    end
  end
  File.rename("#{path}.part", path)
  puts " #{File.size(path) / 1_000_000} MB" unless quiet
  true
end

# One member of a zip file, or nil. Ruby has no zip reader of its own; unzip
# is on macOS and GitHub's runners.
def unzip(zip, member)
  out, _err, status = Open3.capture3("unzip", "-p", zip, member, binmode: true)
  status.success? && !out.empty? ? out.force_encoding("UTF-8").scrub : nil
end

# The newest version of each wanted California bill in one pubinfo zip, from
# its BILL_VERSION_TBL: tab-separated, values in backticks. A version's number
# counts down from 99 (introduced) as it is amended.
def ca_versions(zip, wanted)
  table = unzip(zip, "BILL_VERSION_TBL.dat") or return {}
  table.each_line.each_with_object({}) do |line, found|
    f = line.chomp.split("\t").map { |v| v.delete("`") }
    next unless wanted.key?(f[1])

    version = { "id" => f[0], "num" => f[2].to_i, "date" => f[3].to_s[0, 10], "action" => f[4],
                "lob" => f[14], "zip" => zip }
    found[f[1]] = version if newer?(version, found[f[1]])
  end
end

def newer?(a, b)
  b.nil? || [-a["num"], a["date"]].<=>([-b["num"], b["date"]]).positive?
end

def fetch_ca_digests(settings, records, summaries)
  year = Integer(settings["session"])
  wanted = records.to_h { |r| ["#{year}#{year + 1}0#{r["bill_number"]}", r["bill_number"]] }
  found = {}
  merge = ->(versions) { versions.each { |id, v| found[id] = v if newer?(v, found[id]) } }

  # The current session's daily files: each holds the records added that day.
  if Date.today <= Date.new(year + 2, 1, 1)
    %w[Mon Tue Wed Thu Fri Sat].each do |day|
      zip = File.join(LEGINFO_DIR, "pubinfo_#{day}.zip")
      merge.(ca_versions(zip, wanted)) if download("#{LEGINFO}pubinfo_#{day}.zip", zip, quiet: true)
    end
  end
  missing = wanted.reject { |id, n| found[id] || !recheck?(summaries[n]) }
  unless missing.empty?
    zip = File.join(LEGINFO_DIR, "pubinfo_#{year}.zip")
    merge.(ca_versions(zip, missing)) if download("#{LEGINFO}pubinfo_#{year}.zip", zip)
  end

  fetched = 0
  wanted.each do |id, number|
    version = found[id]
    entry = summaries[number]
    unless version
      summaries[number] = (entry || {}).merge("checked" => Date.today.to_s) if missing.key?(id)
      next
    end
    next if entry && entry["version"] == version["id"] && entry["text"]

    xml = unzip(version["zip"], version["lob"])
    digest = xml && plain_text(xml[%r{<caml:DigestText>(.*?)</caml:DigestText>}m, 1])
    next warn("  #{number}: no Legislative Counsel's Digest in #{version["id"]}") if digest.to_s.empty?

    summaries[number] = { "source" => "Legislative Counsel's Digest", "version" => version["id"],
                          "date" => version["date"], "text" => digest, "checked" => Date.today.to_s }
    fetched += 1
  end
  puts "Legislative Counsel's Digests: #{fetched} new or amended." if fetched.positive?
end

# One bill's latest CRS summary as a summaries entry (no text if it has
# none yet), or nil if the request fails.
def crs_summary(congress, r)
  number = r["bill_number"]
  type = CONGRESS_TYPES[number[/\A[A-Z]+/]] or return nil
  uri = URI("#{CONGRESS_API}/#{congress}/#{type}/#{number[/\d+/]}/summaries")
  uri.query = URI.encode_www_form(format: "json", api_key: CONGRESS_KEY)
  response = Net::HTTP.get_response(uri)
  # Never echo the URL: it carries the key.
  return warn("  #{number}: congress.gov HTTP #{response.code}") unless response.is_a?(Net::HTTPSuccess)

  latest = Array(JSON.parse(response.body)["summaries"]).max_by { |s| [s["actionDate"].to_s, s["updateDate"].to_s] }
  entry = { "hash" => r["change_hash"], "checked" => Date.today.to_s }
  return entry unless latest

  entry.merge("source" => "CRS summary", "version" => latest["actionDesc"], "date" => latest["actionDate"],
              "text" => plain_text(latest["text"]))
rescue StandardError => e
  warn "  #{number}: congress.gov failed (#{e.class})"
  nil
end

def fetch_crs_summaries(settings, records, summaries)
  congress = ((Integer(settings["session"]) - 1789) / 2) + 1
  due = records.select do |r|
    entry = summaries[r["bill_number"]]
    recheck?(entry) || entry["hash"] != r["change_hash"]
  end
  return if due.empty?
  return if CONGRESS_KEY.empty?

  # congress.gov answers slowly (seconds a request), so a few at a time; its
  # limit is 5,000 an hour.
  fetched = 0
  queue = Queue.new
  due.each { |r| queue << r }
  lock = Mutex.new
  Array.new([4, due.size].min) do
    Thread.new do
      while (r = (queue.pop(true) rescue nil))
        entry = crs_summary(congress, r)
        next unless entry

        lock.synchronize do
          fetched += 1 if entry["text"]
          summaries[r["bill_number"]] = (summaries[r["bill_number"]] || {}).merge(entry)
        end
      end
    end
  end.each(&:join)
  puts "CRS summaries: checked #{due.size} bills, #{fetched} have one."
end

# Puts each bill's official summary on its record as "official_summary", for
# keyword_topics, fetching new ones first when `fetch` is set.
def attach_summaries(name, settings, records, fetch:)
  summaries = load_summaries(name)
  if fetch
    case settings["state"]
    when "CA" then fetch_ca_digests(settings, records, summaries)
    when "US" then fetch_crs_summaries(settings, records, summaries)
    end
    save_summaries(name, summaries.slice(*records.map { |r| r["bill_number"] }))
  end
  records.each do |r|
    entry = summaries[r["bill_number"]]
    r["official_summary"] = entry if entry && entry["text"]
  end
end

# A bill's people who aren't committees, as [authors, everyone else]. Authors
# are LegiScan type 1 and principal coauthors type 3, in the order the bill
# lists them; the rest are ordinary coauthors and cosponsors (type 2).
def people(bill, titles, lower)
  person = lambda do |s|
    chamber = s["role"] == "Sen" ? "Senate" : lower
    { "name" => s["name"], "title" => titles[chamber], "party" => s["party"],
      # Congress districts read "HD-CA-23"; California's "SD-018".
      "state" => s["district"].to_s[/\A[HS]D-([A-Z]{2})\b/, 1],
      "district" => s["district"].to_s[/\d+/].to_i }.compact
  end
  bill.fetch("sponsors", [])
      .select { |s| s["committee_sponsor"].to_i.zero? }
      .sort_by { |s| s["sponsor_order"].to_i }
      .partition { |s| [1, 3].include?(s["sponsor_type_id"].to_i) }
      .map { |group| group.map(&person) }
end

def retag(names)
  cached = {}
  Dir[File.join(CACHE_DIR, "*.json")].each do |f|
    next if File.basename(f) == "runs.json"

    b = JSON.parse(File.read(f))
    cached[[b["state"], b.dig("session", "year_start"), b["bill_number"]]] = b
  end
  names.each do |name|
    settings = YAML.load_file(File.join(TRACKER_DIR, "#{name}.yml"))
    settings = YAML.load_file(File.join(TRACKER_DIR, "#{settings["base"]}.yml")).merge(settings) if settings["base"]
    path = File.join(ROOT, "_data", name, "bills.yml")
    next puts("#{name}: no bills yet") unless File.exist?(path)

    ai = Regexp.union(settings.fetch("title_patterns").map { |p| pattern(p) })
    overrides = settings.fetch("short_titles", nil) || {}
    act = settings.fetch("actions", {}).to_h { |k, v| [k.to_sym, pattern(v)] }

    header = File.readlines(path).take_while { |l| l.start_with?("#") }.join
    data = YAML.load_file(path)
    missing = 0
    records = data["bills"].filter_map { |b| cached[[settings["state"], Integer(settings["session"]), b["number"]]] }
    attach_summaries(name, settings, records, fetch: FETCH_SUMMARIES)
    data["bills"].each do |b|
      record = cached[[settings["state"], Integer(settings["session"]), b["number"]]]
      next missing += 1 unless record

      topics = keyword_topics(record)
      if topics.empty? then b.delete("topics") else b["topics"] = topics end
      b["title"], includes = display_title(record["title"], ai, overrides[b["number"]])
      if includes.empty? then b.delete("includes") else b["includes"] = includes end
      others = people(record, settings.fetch("titles"), settings.fetch("lower_chamber"))[1]
      if others.empty? then b.delete("cosponsor_list") else b["cosponsor_list"] = others end
      b["timeline"] = timeline(record, act)
    end
    File.write(path, header + data.to_yaml)
    hand_path = File.join(ROOT, "_data", name, "topics.yml")
    hand = File.exist?(hand_path) ? (YAML.load_file(hand_path) || {}) : {}
    unknown = hand.values.flatten.map { |t| t.delete_prefix("-") }.uniq - TOPIC_RULES.keys
    puts "  #{name}/topics.yml uses tags that aren't in script/topics.yml: #{unknown.join(', ')}" unless unknown.empty?
    untagged = data["bills"].count { |b| !b["topics"] }
    puts "#{name}: retagged #{data["bills"].size - missing} bills#{", #{missing} not in the cache (left as they were)" if missing.positive?}; #{untagged} match no topic."
  end
end

def update(name)
  settings = YAML.load_file(File.join(TRACKER_DIR, "#{name}.yml"))
  # A past session's tracker names its current one as `base` and overrides
  # only what differs (the session year, hand curation).
  if (base = settings.delete("base"))
    settings = YAML.load_file(File.join(TRACKER_DIR, "#{base}.yml")).merge(settings)
  end
  data_dir = File.join(ROOT, "_data", name)
  output = File.join(data_dir, "bills.yml")
  puts "== #{name}"

  runs = File.exist?(RUNS_FILE) ? JSON.parse(File.read(RUNS_FILE)) : {}
  last = runs[name] && Date.parse(runs[name])
  every = Integer(settings.fetch("refresh_days", DEFAULT_REFRESH_DAYS))
  if last && !FORCE && Date.today < last + every
    puts "Skipped: refreshed #{last}; next refresh allowed #{last + every}. (--force overrides.)"
    return
  end
  FileUtils.mkdir_p(CACHE_DIR)
  File.write(RUNS_FILE, JSON.pretty_generate(runs.merge(name => Date.today.to_s)))

  year = Integer(settings.fetch("session"))
  session = api("getSessionList", state: settings.fetch("state"))["sessions"].find do |s|
    s["year_start"] == year && s["special"].to_i.zero?
  end
  raise SessionNotStarted, "LegiScan has no #{year} #{settings["legislature"]} session yet." unless session

  puts "Session: #{session["session_name"]} (id #{session["session_id"]})"

  candidates = {}
  page = 1
  loop do
    result = api("getSearchRaw", id: session["session_id"], query: settings.fetch("search").squeeze(" ").strip,
                                 page: page)["searchresult"]
    Array(result["results"]).each { |r| candidates[r["bill_id"]] = r["change_hash"] }
    break if page >= result.dig("summary", "page_total").to_i

    page += 1
  end

  include_numbers = normalize(settings["include"])
  exclude_numbers = normalize(settings["exclude"])
  unless include_numbers.empty?
    api("getMasterListRaw", id: session["session_id"])["masterlist"].each_value do |entry|
      next unless entry.is_a?(Hash) && include_numbers.include?(entry["number"])

      candidates[entry["bill_id"]] = entry["change_hash"]
    end
  end
  puts "Search returned #{candidates.size} candidate bills."
  raise SessionNotStarted, "No bills in the #{session["session_name"]} yet." if candidates.empty?

  keep = Regexp.union(settings.fetch("title_patterns").map { |p| pattern(p) })
  act = settings.fetch("actions", {}).to_h { |k, v| [k.to_sym, pattern(v)] }
  holding = Array(settings["holding_committees"])
  titles = settings.fetch("titles")
  lower = settings.fetch("lower_chamber")
  ends = settings.fetch("session_end")
  ended = session["sine_die"].to_i == 1 ||
          Date.today >= Date.new(year + ends["years_after_start"], ends["month"], ends["day"])

  kept = []
  review = []
  candidates.each_with_index do |(id, hash), i|
    print "\rReading bills: #{i + 1}/#{candidates.size}"
    bill = bill_record(id, hash)
    number = bill["bill_number"]
    next if exclude_numbers.include?(number)
    # Bills only, unless named in `include`: resolutions and constitutional
    # amendments don't go to the executive, so they don't fit the path drawn.
    next unless bill["bill_type_id"].to_s == "1" || include_numbers.include?(number)

    unless include_numbers.include?(number) || "#{bill["title"]} #{bill["description"]}" =~ keep
      review << "#{number}  #{bill["title"]}"
      next
    end

    kept << bill
  end
  puts

  attach_summaries(name, settings, kept, fetch: true)

  bills = kept.map do |bill|
    number = bill["bill_number"]
    stage = stage_of(bill, act, holding)
    last = bill.fetch("history", []).last || {}
    authors, others = people(bill, titles, lower)

    # Everyone who signed on — authors, coauthors and cosponsors — by party.
    # A bill is bipartisan when both a Democrat and a Republican are on it.
    signers = bill.fetch("sponsors", []).select { |s| s["committee_sponsor"].to_i.zero? }
    parties = signers.map { |s| s["party"].to_s }.reject(&:empty?).tally
    title, includes = display_title(bill["title"], keep, (settings["short_titles"] || {})[number])
    summary = bill["description"].to_s.strip
    topics = keyword_topics(bill)

    {
      "number" => number,
      "title" => title,
      "includes" => includes.empty? ? nil : includes,
      "summary" => summary,
      "authors" => authors.empty? ? nil : authors,
      "cosponsors" => [signers.size - authors.size, 0].max,
      "cosponsor_list" => others.empty? ? nil : others,
      "parties" => parties.empty? ? nil : parties.sort_by { |p, n| [-n, p] }.to_h,
      "bipartisan" => parties.key?("D") && parties.key?("R"),
      "topics" => topics.empty? ? nil : topics,
      "stage" => stage,
      # Below the executive's desk, a bill that stopped moving is dead once
      # the session has ended, or earlier if the record says so.
      "ended" => stage >= 5 || ended || bill["status"].to_i == 6 ||
                 (act[:died] && bill.fetch("history", []).any? { |h| h["action"] =~ act[:died] }),
      "last_action" => last["action"],
      "last_action_date" => last["date"],
      "timeline" => timeline(bill, act),
      "url" => bill["state_link"].to_s.empty? ? bill["url"] : bill["state_link"]
    }.compact
  end

  bills.sort_by! { |b| [b["number"][/\A\D+/], b["number"][/\d+/].to_i] }
  raise TrackerError, "No bills matched; leaving #{output.sub("#{ROOT}/", "")} as it is." if bills.empty?

  data = {
    "session" => session["session_name"],
    "years" => "#{session["year_start"]}–#{session["year_end"]}",
    "session_ended" => ended,
    "fetched" => Time.now.strftime("%Y-%m-%d"),
    "bills" => bills
  }
  header = <<~YAML
    # #{settings["name"]} AI bills, from LegiScan. Generated — do not edit by hand.
    # Settings: script/trackers/#{name}.yml. To refresh: ruby script/update.rb #{name}
  YAML
  FileUtils.mkdir_p(data_dir)
  File.write(output, header + data.to_yaml)

  counts = bills.group_by { |b| b["stage"] }.transform_values(&:size)
  puts "Wrote #{bills.size} bills to _data/#{name}/bills.yml."
  puts "  furthest stage reached: #{counts.sort.map { |s, n| "#{s}=#{n}" }.join(', ')}"

  # Hand tags are never touched by a refresh. Flag hand tags whose bill number
  # matches nothing (usually a typo), and bills with no topic of either kind.
  numbers = bills.map { |b| b["number"] }
  topics = File.exist?(File.join(data_dir, "topics.yml")) ? (YAML.load_file(File.join(data_dir, "topics.yml")) || {}) : {}
  stray = topics.keys.map(&:to_s) - numbers
  untagged = bills.reject { |b| b["topics"] }.map { |b| b["number"] } - topics.keys.map(&:to_s)
  puts "\n_data/#{name}/topics.yml tags bills that aren't in the set: #{stray.join(', ')}" unless stray.empty?
  puts "\n#{untagged.size} bills match no topic in script/topics.yml and have no hand tag: #{untagged.join(', ')}" unless untagged.empty?

  return if review.empty?

  puts "\nThe search also found these, whose titles don't match. Add any that"
  puts "belong to `include` in script/trackers/#{name}.yml:"
  review.sort.each { |line| puts "  #{line}" }
end

# Run directly, not when loaded by another script.
return unless $PROGRAM_NAME == __FILE__

current = Dir[File.join(TRACKER_DIR, "*.yml")].sort.reject { |f| YAML.load_file(f).key?("base") }
names = ARGV.empty? ? current.map { |f| File.basename(f, ".yml") } : ARGV
require_relative "pages"
if RETAG
  retag(ARGV.empty? ? Dir[File.join(TRACKER_DIR, "*.yml")].map { |f| File.basename(f, ".yml") }.sort : ARGV)
  BillPages.write_all
  exit
end
failed = false
names.each do |name|
  abort "No tracker named #{name}; see script/trackers/." unless File.exist?(File.join(TRACKER_DIR, "#{name}.yml"))
  begin
    update(name)
  rescue SessionNotStarted => e
    puts e.message
  rescue TrackerError => e
    warn e.message
    failed = true
  end
  puts
end
BillPages.write_all   # one page per bill; see script/pages.rb
puts "LegiScan requests this run: #{$requests}."
exit 1 if failed
