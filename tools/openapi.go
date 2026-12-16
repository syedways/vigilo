// Run from the emitted Go module with mise run openapi.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"reflect"
	"strings"

	"vigilo/server"
	"vigilo/storage"
)

type object = map[string]any

var schemas = object{}

// Follow JSON tags on the emitted types. Fail on unfamiliar wire types.
func schema(t reflect.Type) object {
	if t.PkgPath() == "github.com/ivov/lisette/prelude" && strings.HasPrefix(t.Name(), "Option[") {
		value, ok := t.FieldByName("SomeVal")
		if !ok {
			panic("unrecognized Lisette Option")
		}
		return object{"anyOf": []object{schema(value.Type), {"type": "null"}}}
	}
	switch t.Kind() {
	case reflect.String:
		return object{"type": "string"}
	case reflect.Bool:
		return object{"type": "boolean"}
	case reflect.Int:
		return object{"type": "integer"}
	case reflect.Int64:
		return object{"type": "integer", "format": "int64"}
	case reflect.Slice:
		return object{"type": "array", "items": schema(t.Elem())}
	case reflect.Struct:
		name := t.Name()
		ref := object{"$ref": "#/components/schemas/" + name}
		if _, exists := schemas[name]; exists {
			return ref
		}
		props := object{}
		required := []string{}
		schemas[name] = object{"type": "object", "properties": props, "additionalProperties": false}
		for field := range t.Fields() {
			key, option, _ := strings.Cut(field.Tag.Get("json"), ",")
			if key == "-" {
				continue
			}
			if !field.IsExported() || key == "" || (option != "" && option != "omitempty") || props[key] != nil {
				panic("unsupported JSON field " + name + "." + field.Name)
			}
			if option == "" {
				required = append(required, key)
			}
			props[key] = schema(field.Type)
		}
		schemas[name].(object)["required"] = required
		return ref
	default:
		panic("unsupported JSON type " + t.String())
	}
}

func constrain(model, field string, rules object) {
	props := schemas[model].(object)["properties"].(object)
	target := props[field].(object)
	for key, value := range rules {
		target[key] = value
	}
}

func constrainValue(model, field string, rules object) {
	props := schemas[model].(object)["properties"].(object)
	target := props[field].(object)
	if variants, ok := target["anyOf"].([]object); ok {
		target = variants[0]
	}
	for key, value := range rules {
		target[key] = value
	}
}

type operation struct {
	id          string
	tag         string
	summary     string
	description string
	response    string
	body        any
	example     object
}

func content(description string, shape, example object) object {
	return object{"description": description, "content": object{"application/json": object{"schema": shape, "example": example}}}
}

func document() object {
	agent := object{"name": "web", "last_contact_ms": nil, "online": false}
	check := object{"id": "api", "name": "api", "kind": "http", "group": nil, "link": nil, "stale": false, "latest": nil}
	sample := object{"source": "server", "checked_at_ms": 1700000090000, "duration_ms": 7, "outcome": "up", "reason": nil, "status_code": 200, "tls_expires_at_ms": nil, "detail": nil}
	serverInfo := object{"started_at_ms": 1700000000122, "uptime_ms": 90001, "startup_grace_ms": 0, "in_startup_grace": false}
	operations := map[server.ReadTag]operation{
		server.ReadServer: {"getServer", "Server", "Get server uptime",
			"See when Vigilo started and how long it has been running. Uptime resets each time the server restarts. The dashboard shows both values in whole seconds.",
			"Start time and uptime in milliseconds.", server.ServerInfo{}, serverInfo},
		server.ReadStatus: {"getStatus", "Server", "Get status snapshot",
			"Get server uptime, all configured checks, and all registered agents evaluated against a single timestamp for comparing monitors.",
			"Timestamped snapshot of server, check, and agent status.", server.StatusSnapshot{}, object{"captured_at_ms": 1700000090123, "server": serverInfo, "checks": []object{check}, "agents": []object{agent}}},
		server.ReadChecks: {"listChecks", "Checks", "List checks",
			"See the latest result for each check. Vigilo lists checks by ID in ascending ASCII order. If no checks are configured, the list is empty.\n\nA check is pending when Vigilo has no results on file for it. In that case, `latest` is `null`.",
			"Configured checks and their latest results.", server.CheckList{}, object{"checks": []object{check}}},
		server.ReadCheck: {"getCheck", "Checks", "Get a check",
			"See how Vigilo probes a check and how it turned out last time. Vigilo keeps the target URL or address private.\n\nIf no results remain for this check, `latest` is `null`. If the ID doesn’t match a configured check, Vigilo returns `404`.",
			"Check settings and latest result.", server.CheckDetail{}, object{"id": "api", "name": "api", "kind": "http", "group": nil, "link": nil, "interval_ms": 30000, "timeout_ms": 5000, "expected_status": nil, "follow_redirects": false, "stale": false, "latest": nil}},
		server.ReadHistory: {"getCheckHistory", "Checks", "Get check history",
			fmt.Sprintf("Browse up to %d results per page. Vigilo shows the results it saved most recently first, even when two checks started at the same time.\n\nTo load older results, copy `next_cursor` into the `cursor` parameter for the same check. Stop when `next_cursor` is `null`. Refresh the first page to see new results. Older results may expire between requests.\n\nIf no results remain, `samples` is empty and `next_cursor` is `null`. An unknown check ID returns `404`.", storage.HistoryLimit),
			"The check results for this page and a cursor to the next page.", server.HistoryPage{}, object{"samples": []object{sample}, "next_cursor": nil}},
		server.ReadAgents: {"listAgents", "Agents", "List agents",
			"See which agents are online and when each one last reported. Vigilo lists all registered agents by name in ascending ASCII order, even those that haven’t reported yet. If no agents are registered, the list is empty.",
			"Registered agents and their last contact times.", server.AgentList{}, object{"agents": []object{agent}}},
		server.ReadAgent: {"getAgent", "Agents", "Get an agent",
			"See when an agent last reported and whether Vigilo considers it online. An agent stays online for 90 seconds after contact, including the 90-second mark. Vigilo determines this before rounding the timestamp to milliseconds.\n\nIf the agent has never reported, `last_contact_ms` is `null` and `online` is `false`. An unknown agent name returns `404`.",
			"Last contact and server-computed online state.", server.AgentInfo{}, agent},
	}
	failures := object{}
	paths := object{}
	identity := object{"type": "string", "pattern": "^[a-z0-9_-]+$"}
	cursor := object{"type": "string", "minLength": 1}
	for _, route := range server.ReadRoutes() {
		tag := route.Operation.Tag
		op, ok := operations[tag]
		if !ok || paths[route.Path] != nil {
			panic("duplicate or undocumented route " + route.Path)
		}
		delete(operations, tag)
		params := []object{}
		_, rest, detail := strings.Cut(route.Path, "{")
		if detail {
			key, _, ok := strings.Cut(rest, "}")
			if !ok || key == "" || strings.Contains(rest, "{") {
				panic("invalid path " + route.Path)
			}
			description := "Use the `id` from the list of checks."
			example := check["id"]
			if key == "name" {
				description = "Use the `name` from the list of agents."
				example = agent["name"]
			}
			params = append(params, object{"in": "path", "name": key, "description": description, "required": true, "schema": identity, "example": example})
		}
		if tag == server.ReadHistory {
			params = append(params, object{"name": "limit", "in": "query", "description": "Choose how many results to return per page.", "example": 1, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.HistoryLimit, "default": storage.HistoryLimit}}, object{"name": "cursor", "in": "query", "description": "Leave this out on the first request. For older results, use `next_cursor` from the previous page for this check.", "schema": cursor})
		}
		bodyType := reflect.TypeOf(op.body)
		shape := schema(bodyType)
		for name, example := range op.example {
			constrain(bodyType.Name(), name, object{"examples": []any{example}})
		}
		responses := object{"200": content(op.response, shape, op.example)}
		for _, reason := range []server.ApiErrorTag{server.ApiErrorInvalid, server.ApiErrorUnauthorized, server.ApiErrorForbidden, server.ApiErrorMissing, server.ApiErrorMethod, server.ApiErrorUnavailable} {
			if reason == server.ApiErrorMissing && !detail || reason == server.ApiErrorUnavailable && tag == server.ReadServer {
				continue
			}
			status, code, message := server.ErrorDetails(server.ApiError{Tag: reason})
			example := object{"error": object{"code": code, "message": message}}
			failures[code] = content(message, object{"allOf": []object{schema(reflect.TypeFor[server.ErrorBody]()), {"const": example}}}, example)
			responses[fmt.Sprint(status)] = object{"$ref": "#/components/responses/" + code}
		}
		paths[route.Path] = object{"get": object{"operationId": op.id, "tags": []string{op.tag}, "summary": op.summary, "description": op.description, "parameters": params, "responses": responses}}
	}
	if len(operations) != 0 {
		panic("documentation for unregistered reads")
	}
	for name, description := range map[string]string{
		"AgentInfo":   "A registered agent's last contact and current online state.",
		"AgentList":   "Registered agents in ascending ASCII order by name.",
		"CheckDetail": "A configured check's probe settings and latest retained result.",
		"CheckInfo":   "A summary of one check and its latest available result.",
		"CheckList":   "Configured checks in ascending ASCII order by ID.",
		"ErrorBody":   "Response body for a failed monitoring request.",
		"Failure":     "Use the error code to handle the failure in your client. The message is safe to display.",
		"HistoryPage": "One page of check results and a cursor you can use to request older results.",
		"Sample":         "The outcome of one probe observation, including timing, failure classification, HTTP status, verified TLS expiry, and bounded diagnostics.",
		"ServerInfo":     "Start time and elapsed uptime of the current Vigilo process.",
		"StatusSnapshot": "Timestamped status snapshot of server uptime, configured checks, and registered agents.",
	} {
		schemas[name].(object)["description"] = description
	}
	for _, name := range []string{"CheckDetail", "CheckInfo"} {
		constrain(name, "id", identity)
		constrain(name, "id", object{"description": "Configured check ID."})
		constrain(name, "name", object{"description": "Display label for the check. Defaults to the check ID.", "minLength": 1, "maxLength": server.MaxNameBytes})
		constrain(name, "kind", object{"description": "Probe kind (`http` or `tcp`).", "enum": []string{"http", "tcp"}})
		constrain(name, "group", object{"description": "Optional group label for organizing checks, or `null` when unset."})
		constrainValue(name, "group", object{"minLength": 1, "maxLength": server.MaxGroupBytes})
		constrain(name, "link", object{"description": "Optional HTTP or HTTPS reference link for the target, or `null` when unset."})
		constrainValue(name, "link", object{"minLength": 1, "maxLength": server.MaxLinkBytes})
		constrain(name, "stale", object{"description": "Whether the check is overdue for a scheduled sample relative to its interval, timeout, and startup grace window."})
		constrain(name, "latest", object{"description": "The most recent result still available for this check. If the check is pending, this value is `null`."})
	}
	constrain("AgentInfo", "last_contact_ms", object{"description": "When the agent last reported, in Unix milliseconds. This is `null` until the first report."})
	constrain("AgentInfo", "online", object{"description": "Vigilo marks the agent online if it last reported between 0 and 90 seconds ago, inclusive. It uses the full timestamp before rounding to milliseconds."})
	constrain("CheckList", "checks", object{"description": "All configured checks in ascending ID order, including pending checks."})
	constrain("AgentList", "agents", object{"description": "All registered agents in ascending name order, including those never seen."})
	constrain("ServerInfo", "started_at_ms", object{"description": "Server process start time in Unix milliseconds."})
	constrain("ServerInfo", "startup_grace_ms", object{"description": "Configured startup grace period before active probes begin, in milliseconds.", "minimum": 0})
	constrain("ServerInfo", "in_startup_grace", object{"description": "Whether the server is currently inside its configured startup grace period."})
	constrain("StatusSnapshot", "captured_at_ms", object{"description": "Unix timestamp in milliseconds when Vigilo evaluated this snapshot."})
	constrain("StatusSnapshot", "server", object{"description": "Server process uptime and startup grace status at `captured_at_ms`."})
	constrain("StatusSnapshot", "checks", object{"description": "All configured checks in ascending ID order, evaluated at `captured_at_ms`."})
	constrain("StatusSnapshot", "agents", object{"description": "All registered agents in ascending name order, evaluated at `captured_at_ms`."})
	constrain("HistoryPage", "samples", object{"description": "Vigilo lists the last result it saved first, even when timestamps match."})
	constrain("Sample", "source", object{"description": "Identity of the source that recorded this observation.", "minLength": 1})
	constrain("Sample", "checked_at_ms", object{"description": "Unix timestamp in milliseconds when the check began."})
	constrain("AgentInfo", "name", identity)
	constrain("AgentInfo", "name", object{"description": "Registered agent name."})
	constrain("Sample", "outcome", object{"description": "Whether the observation succeeded (`up`) or failed (`down`).", "enum": []string{"up", "down"}})
	constrain("Sample", "reason", object{"description": "Structured failure category when `outcome` is `down`, or `null` when `up`."})
	constrainValue("Sample", "reason", object{"enum": []string{"dns", "connect", "tls", "timeout", "unexpected_response", "error"}})
	constrain("Sample", "status_code", object{"description": "The HTTP status code the target returned, or `null` when unavailable."})
	constrainValue("Sample", "status_code", object{"minimum": 100, "maximum": 999})
	constrain("Sample", "tls_expires_at_ms", object{"description": "Earliest verified TLS certificate expiration in Unix milliseconds, or `null` when unverified or not HTTPS."})
	constrain("Sample", "detail", object{"description": "Bounded, sanitized diagnostic message when `outcome` is `down`, or `null` when omitted or `up`."})
	constrainValue("Sample", "detail", object{"minLength": 1, "maxLength": storage.MaxDetailBytes})
	constrain("Sample", "duration_ms", object{"description": "Check duration in milliseconds.", "minimum": 0})
	constrain("ServerInfo", "uptime_ms", object{"description": "How long the server has been running, in milliseconds. The dashboard shows whole seconds.", "minimum": 0})
	constrain("CheckDetail", "interval_ms", object{"description": "How long Vigilo waits between probes, in milliseconds.", "minimum": 1000})
	constrain("CheckDetail", "timeout_ms", object{"description": "Maximum duration allowed for each probe attempt, in milliseconds.", "minimum": 1})
	constrain("CheckDetail", "expected_status", object{"description": "Sorted list of accepted HTTP status codes, or `null` when accepting any 2xx status or for TCP checks."})
	constrainValue("CheckDetail", "expected_status", object{"minItems": 1, "uniqueItems": true, "items": object{"type": "integer", "minimum": 100, "maximum": 599}})
	constrain("CheckDetail", "follow_redirects", object{"description": "Whether HTTP redirects are followed, or `null` for TCP checks."})
	constrain("HistoryPage", "next_cursor", object{"description": "Use this value as `cursor` to fetch older results for the same check. A value of `null` means you’ve reached the end."})
	return object{
		"openapi": "3.1.0",
		"info":    object{"title": "Vigilo monitoring reads", "version": "1.0.0-pre", "description": "Use the monitoring API to check server uptime, review check results, and see when agents last reported. This API is in preview. Agent reporting has its own version.\n\nIf your server uses password authentication, send either a read-only bearer token or your admin credentials with HTTP Basic authentication. Use only one per request. If you’ve disabled authentication on a trusted loopback address, omit the Authorization header.\n\nTimestamps count milliseconds since January 1, 1970 at midnight UTC. Each endpoint accepts only the query parameters listed on its page. Specify each parameter once."},
		"servers": []object{{"url": "/", "description": "Use your Vigilo server's origin."}},
		"tags": []object{
			{"name": "Server", "description": "See when Vigilo started, how long it has been running, and capture a timestamped status snapshot."},
			{"name": "Checks", "description": "Review the latest results or browse a check’s history."},
			{"name": "Agents", "description": "Find out which agents are online and when they last reported."},
		},
		"security":   []object{{"reader": []string{}}, {"admin": []string{}}},
		"paths":      paths,
		"components": object{"schemas": schemas, "responses": failures, "securitySchemes": object{"reader": object{"type": "http", "scheme": "bearer", "description": "Send the read-only token as `Authorization: Bearer <token>`. Agent tokens cannot read monitoring data."}, "admin": object{"type": "http", "scheme": "basic", "description": "Use HTTP Basic authentication with the configured admin username and password."}}},
	}
}

func main() {
	check := flag.Bool("check", false, "check the committed contract")
	flag.Parse()
	const path = "../site/public/openapi.json"
	data, err := json.MarshalIndent(document(), "", "  ")
	if err != nil {
		panic(err)
	}
	data = append(data, '\n')
	if *check {
		current, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(current, data) {
			fmt.Fprintln(os.Stderr, "OpenAPI contract is stale. Run mise run openapi and review the diff.")
			os.Exit(1)
		}
	} else if err := os.WriteFile(path, data, 0644); err != nil {
		panic(err)
	}
}
