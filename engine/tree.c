// One parser, input buffer and live tree per worker process.
// Frame header: grammar, slot, start, old end (UINT32_MAX for replacement),
// payload length, optional Python call facts flag.
#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <tree_sitter/api.h>

// Portable builds specify one grammar per module. The native worker has all.
#ifndef GRAMMARS
#define GRAMMARS(X)                                                            \
  X(c)                                                                         \
  X(c_sharp)                                                                   \
  X(cpp)                                                                       \
  X(go)                                                                        \
  X(java)                                                                      \
  X(javascript)                                                                \
  X(kotlin) X(php) X(python) X(ruby) X(rust) X(swift) X(tsx) X(typescript)
#endif
#define DECLARE(g) extern const TSLanguage *tree_sitter_##g(void);
GRAMMARS(DECLARE)

static TSParser *parser;
static TSTree *tree;
static TSTreeCursor cursor;
static TSNode node;
static char *source;
static char *scratch;
static uint32_t depth;
static bool js;

static const TSLanguage *language(const char *name) {
#define SELECT(g)                                                              \
  if (!strcmp(name, #g))                                                       \
    return tree_sitter_##g();
  GRAMMARS(SELECT)
  return NULL;
}

// Slot zero is for one-shot or oversized inputs. Other slots are assigned by
// the host, which owns the corresponding UTF-8 prefix/suffix calculation.
enum { SLOTS = 17, MAX_CACHE_BYTES = 65536, MAX_INPUT = 64 * 1024 * 1024 };
typedef struct {
  TSTree *tree;
  char *bytes;
  unsigned length;
} Document;
static Document documents[SLOTS + 1];
static Document *current;
static bool incremental, python, facts;

static TSPoint point_after(TSPoint point, const char *bytes, unsigned start,
                           unsigned end) {
  for (unsigned i = start; i < end; i++) {
    if (bytes[i] == '\n') {
      point.row++;
      point.column = 0;
    } else
      point.column++;
  }
  return point;
}

static void release(Document *doc) {
  if (doc->tree)
    ts_tree_delete(doc->tree);
  free(doc->bytes);
  *doc = (Document){0};
}

#ifdef __wasm__
// The portable worker receives only the captured input. No filesystem or
// stdio imports are needed to scan, and no path is passed to the parser.
#define HOST(symbol) __attribute__((import_module("scan"), import_name(symbol)))
HOST("next") extern int32_t next_file(char *name);
HOST("copy") extern void copy_source(char *out);
HOST("record") extern void record(unsigned rule, unsigned line);
#endif

int32_t sg_read(void) {
  char name[32];
#ifdef __wasm__
  int32_t size = next_file(name);
  if (size < 0)
    return 0;
  unsigned length = size, slot = 0, start = 0, end = UINT32_MAX, collect = 0;
  if (length > MAX_INPUT)
    return -1;
#else
  char line[96];
  unsigned slot, start, end, length, collect = 0;
  if (!fgets(line, sizeof line, stdin))
    return feof(stdin) ? 0 : -1;
  if (sscanf(line, "%31s %u %u %u %u %u", name, &slot, &start, &end, &length,
             &collect) < 5 ||
      slot > SLOTS || length > MAX_INPUT)
    return -1;
#endif
  const TSLanguage *lang = language(name);
  if (!parser)
    parser = ts_parser_new();
  if (!lang || !parser || !ts_parser_set_language(parser, lang))
    return -1;
  facts = collect != 0;
  current = &documents[slot];
  incremental = end != UINT32_MAX;
  if (!incremental) {
    if (start)
      return -1;
    release(current);
    end = 0;
  } else if (!slot || !current->tree ||
             ts_tree_language(current->tree) != lang || start > end ||
             end > current->length)
    return -1;
  unsigned suffix = current->length - end, total = start + length + suffix;
  if (total > (slot == SLOTS ? 1024 * 1024
               : slot        ? MAX_CACHE_BYTES
                             : MAX_INPUT))
    return -1;
  source = malloc((size_t)total + 1);
  if (!source)
    return -1;
#ifdef __wasm__
  copy_source(source);
#else
  if (fread(source + start, 1, length, stdin) != length)
    return -1;
#endif
  source[total] = 0;
  if (incremental) {
    memcpy(source, current->bytes, start);
    memcpy(source + start + length, current->bytes + end, suffix);
    TSPoint begin = point_after((TSPoint){0, 0}, source, 0, start);
    TSInputEdit edit = {start,
                        end,
                        start + length,
                        begin,
                        point_after(begin, current->bytes, start, end),
                        point_after(begin, source, start, start + length)};
    ts_tree_edit(current->tree, &edit);
  }
  tree = ts_parser_parse_string(parser, current->tree, source, total);
  release(current);
  if (!tree) {
    free(source);
    return -1;
  }
  *current = (Document){tree, source, total};
  js = !strcmp(name, "javascript") || !strcmp(name, "typescript") ||
       !strcmp(name, "tsx");
  python = !strcmp(name, "python");
  node = ts_tree_root_node(tree);
  cursor = ts_tree_cursor_new(node);
  depth = 0;
  return ts_node_has_error(node) ? 2 : 1;
}

void sg_finish(int32_t status) {
  ts_tree_cursor_delete(&cursor);
  if (current == documents)
    release(current);
#ifdef __wasm__
  record(0, status);
#else
  printf("=%d %d\n", status, incremental);
  fflush(stdout);
#endif
}

void sg_close(void) {
  free(scratch);
  for (unsigned i = 0; i <= SLOTS; i++)
    release(&documents[i]);
  if (parser)
    ts_parser_delete(parser);
}

// Iterative preorder. Ignore unnamed punctuation just like namedChildren in the
// JS binding.
uint32_t sg_next(void) {
  if (ts_tree_cursor_goto_first_child(&cursor)) {
    ++depth;
    node = ts_tree_cursor_current_node(&cursor);
    if (ts_node_is_named(node))
      return depth;
  }
  while (depth) {
    if (ts_tree_cursor_goto_next_sibling(&cursor)) {
      node = ts_tree_cursor_current_node(&cursor);
      if (ts_node_is_named(node))
        return depth;
    } else {
      ts_tree_cursor_goto_parent(&cursor);
      --depth;
    }
  }
  return 0;
}

const char *sg_kind(void) { return ts_node_type(node); }
const char *sg_field(void) {
  const char *name = ts_tree_cursor_current_field_name(&cursor);
  return name ? name : "";
}
bool sg_js(void) { return js; }
void sg_emit(uint32_t rule) {
#ifdef __wasm__
  record(rule, ts_node_start_point(node).row + 1);
#else
  printf("%u %u\n", rule, ts_node_start_point(node).row + 1);
#endif
}

static TSNode field(TSNode n, const char *key) {
  return ts_node_child_by_field_name(n, key, strlen(key));
}
static bool is(TSNode n, const char *key) {
  return !ts_node_is_null(n) && !strcmp(ts_node_type(n), key);
}
static const char *identifier(TSNode n, bool lower) {
  static char word[32];
  if (ts_node_is_null(n))
    return "";
  unsigned start = ts_node_start_byte(n), len = ts_node_end_byte(n) - start;
  if (len >= sizeof word)
    return "";
  for (unsigned i = 0; i < len; ++i) {
    unsigned char c = source[start + i];
    if (!c || c > 127)
      return "";
    word[i] = lower ? tolower(c) : c;
  }
  word[len] = 0;
  return word;
}

bool sg_membership(void) {
  uint32_t count = ts_node_child_count(node);
  for (uint32_t i = 0; i < count; ++i) {
    TSNode op = ts_node_child(node, i);
    if (is(op, "in") || is(op, "not in"))
      return true;
  }
  return false;
}

static bool arguments(TSNode n) {
  return is(n, "arguments") || is(n, "argument_list") ||
         is(n, "value_arguments");
}

static bool wrapper(TSNode n) {
  return is(n, "parenthesized_expression") || is(n, "as_expression") ||
         is(n, "satisfies_expression") || is(n, "type_assertion") ||
         is(n, "non_null_expression");
}

static TSNode unwrap(TSNode n) {
  while (wrapper(n)) {
    TSNode child = ts_node_named_child(n, 0);
    while (!ts_node_is_null(child) &&
           (ts_node_is_extra(child) || is(child, "type_arguments")))
      child = ts_node_next_named_sibling(child);
    if (ts_node_is_null(child))
      break;
    n = child;
  }
  return n;
}

const char *sg_callee(void) {
  TSNode n = field(node, "function");
  if (ts_node_is_null(n))
    n = field(node, "name");
  if (ts_node_is_null(n))
    n = field(node, "method");
  if (ts_node_is_null(n))
    n = field(node, "callee");
  if (ts_node_is_null(n)) {
    n = ts_node_named_child(node, 0);
    while (arguments(n))
      n = ts_node_next_named_sibling(n);
  }
  if (ts_node_is_null(n) || is(n, "subscript_expression"))
    return "";
  if (python && is(unwrap(n), "lambda"))
    return "";
  if (js) {
    n = unwrap(n);
    if (is(n, "member_expression")) {
      TSNode prop = field(n, "property");
      const char *method = identifier(prop, false);
      if (!strcmp(method, "call") || !strcmp(method, "apply")) {
        TSNode target = unwrap(field(n, "object"));
        if (!is(target, "member_expression"))
          return "";
        prop = field(target, "property");
      }
      return identifier(prop, true);
    }
  }
  // Search right to left, skipping argument lists and nested calls.
  TSTreeCursor walk = ts_tree_cursor_new(n);
  const char *result = "";
  for (;;) {
    TSNode item = ts_tree_cursor_current_node(&walk);
    if (is(item, "identifier") || is(item, "property_identifier") ||
        is(item, "field_identifier") || is(item, "method_identifier") ||
        is(item, "simple_identifier") || is(item, "name") ||
        is(item, "constant")) {
      result = identifier(item, true);
      break;
    }
    if (ts_node_is_named(item) && !arguments(item) &&
        !is(item, "type_arguments") && !is(item, "type_argument_list") &&
        !is(item, "call") && !is(item, "call_expression") &&
        !is(item, "method_invocation") &&
        !is(item, "call_expression_statement") &&
        !is(item, "invocation_expression") &&
        !is(item, "function_call_expression") &&
        ts_tree_cursor_goto_last_child(&walk))
      continue;
    while (!ts_tree_cursor_goto_previous_sibling(&walk)) {
      if (!ts_tree_cursor_goto_parent(&walk))
        goto done;
    }
  }
done:
  ts_tree_cursor_delete(&walk);
  return result;
}

// Invoking a generator lambda only constructs a generator. A nested
// lambda's body has its own yields, but its defaults run in this scope.
static bool generator_lambda(void) {
  TSNode body = field(node, "body");
  if (ts_node_is_null(body))
    return false;
  TSTreeCursor walk = ts_tree_cursor_new(body);
  bool found = false;
  for (;;) {
    TSNode item = ts_tree_cursor_current_node(&walk);
    if (is(item, "yield")) {
      found = true;
      break;
    }
    const char *role = ts_tree_cursor_current_field_name(&walk);
    if ((!role || strcmp(role, "body")) && ts_tree_cursor_goto_first_child(&walk))
      continue;
    while (!ts_tree_cursor_goto_next_sibling(&walk)) {
      if (!ts_tree_cursor_goto_parent(&walk))
        goto done;
    }
  }
done:
  ts_tree_cursor_delete(&walk);
  return found;
}

const char *sg_callback(void) {
  TSNode expression = node, parent = ts_node_parent(node);
  while (wrapper(parent)) {
    expression = parent;
    parent = ts_node_parent(parent);
  }
  if (python)
    return is(parent, "call") && ts_node_eq(field(parent, "function"), expression) &&
                   !generator_lambda()
               ? "()"
               : "";
  if (is(parent, "member_expression")) {
    const char *method = identifier(field(parent, "property"), false);
    TSNode call = ts_node_parent(parent);
    return (!strcmp(method, "call") || !strcmp(method, "apply")) &&
                   is(call, "call_expression") &&
                   ts_node_eq(field(call, "function"), parent)
               ? "()"
               : "";
  }
  if (is(parent, "new_expression") && is(node, "function_expression") &&
      ts_node_eq(field(parent, "constructor"), expression))
    return "()";
  if (is(parent, "call_expression") &&
      ts_node_eq(field(parent, "function"), expression))
    return "()";
  if (!is(parent, "arguments"))
    return "";
  TSNode first = ts_node_named_child(parent, 0);
  while (!ts_node_is_null(first) && ts_node_is_extra(first))
    first = ts_node_next_named_sibling(first);
  if (!ts_node_eq(first, expression))
    return "";
  TSNode call = ts_node_parent(parent);
  if (ts_node_is_null(call))
    return "";
  TSNode fn = field(call, "function");
  return ts_node_is_null(fn) ? "" : identifier(field(fn, "property"), false);
}

// Identifier views are consumed immediately by Blood's CStr.to_str().
// The parser only sees the immutable input before traversal starts.
bool sg_python(void) { return python; }
static size_t capacity;
static const char *name_of(TSNode n) {
  if (!is(n, "identifier"))
    return "";
  unsigned start = ts_node_start_byte(n), length = ts_node_end_byte(n) - start;
  if (length >= capacity) {
    char *next = realloc(scratch, (size_t)length + 1);
    if (!next)
      abort();
    scratch = next;
    capacity = (size_t)length + 1;
  }
  memcpy(scratch, source + start, length);
  scratch[length] = 0;
  return scratch;
}

// The result expression precedes its clauses in source order. Enumerate
// targets before visiting that expression. Never descend into an iterable,
// annotation, default value, or the receiver of an attribute/subscript write.
// Blood drains this cursor before advancing the main syntax cursor.
const char *sg_local(bool first) {
  static TSTreeCursor targets;
  static unsigned level;
  static bool first_param;
  bool params = is(node, "function_definition") || is(node, "lambda");
  bool loop = is(node, "for_statement");
  if (first) {
    TSNode root = params ? field(node, "parameters") : node;
    if (ts_node_is_null(root))
      return "";
    targets = ts_tree_cursor_new(root);
    level = ts_tree_cursor_goto_first_child(&targets) ? 1 : 0;
    first_param = true;
  } else {
    goto advance;
  }
  while (level) {
    TSNode target = ts_tree_cursor_current_node(&targets);
    if (params) {
      if (!ts_node_is_named(target) || ts_node_is_extra(target))
        goto advance;
      if (is(target, "typed_default_parameter") ||
          is(target, "default_parameter"))
        target = field(target, "name");
      else if (is(target, "typed_parameter"))
        target = ts_node_named_child(target, 0);
      bool splat = is(target, "list_splat_pattern") ||
                   is(target, "dictionary_splat_pattern");
      if (splat)
        target = ts_node_named_child(target, 0);
      bool receiver = first_param && !splat;
      first_param = false;
      if (!is(target, "identifier"))
        goto advance;
      if (facts)
        printf("@%u 1 0 parameter %s %u %u\n", depth + 1,
               receiver ? "first" : "-", ts_node_start_byte(target),
               ts_node_end_byte(target));
      return name_of(target);
    }
    if (!loop && level == 1 && !is(target, "for_in_clause"))
      goto advance;
    if (level == (loop ? 1u : 2u)) {
      const char *role = ts_tree_cursor_current_field_name(&targets);
      if (!role || strcmp(role, "left"))
        goto advance;
    }
    // Attribute targets mutate the receiver without binding its name.
    // Report writes alongside comprehension locals, including unpacking.
    if (is(target, "attribute")) {
      if (facts && !loop)
        printf("@%u 1 0 write - %u %u\n", depth + 1,
               ts_node_start_byte(target), ts_node_end_byte(target));
      goto advance;
    }
    if (is(target, "subscript"))
      goto advance;
    if (is(target, "identifier")) {
      if (facts && !loop)
        printf("@%u 1 0 local - %u %u\n", depth + 1,
               ts_node_start_byte(target), ts_node_end_byte(target));
      return name_of(target);
    }
    if (ts_tree_cursor_goto_first_child(&targets)) {
      level++;
      continue;
    }
  advance:
    while (level && !ts_tree_cursor_goto_next_sibling(&targets)) {
      ts_tree_cursor_goto_parent(&targets);
      level--;
    }
  }
  ts_tree_cursor_delete(&targets);
  return "";
}

const char *sg_name(void) { return name_of(node); }
const char *sg_rhs(void) {
  TSNode right = field(node, "right");
  if (ts_node_is_null(right))
    return "";
  if (is(right, "call")) {
    const char *name = name_of(field(right, "function"));
    if (!strcmp(name, "set") || !strcmp(name, "frozenset") ||
        !strcmp(name, "dict") || !strcmp(name, "list") ||
        !strcmp(name, "tuple"))
      return name;
    return "";
  }
  return ts_node_type(right);
}
uint32_t sg_arity(void) { return ts_node_child_count(node); }
const char *sg_operand(uint32_t i) {
  TSNode op = ts_node_child(node, i);
  if (!is(op, "in") && !is(op, "not in"))
    return "";
  const char *name = name_of(ts_node_child(node, i + 1));
  return *name ? name : "?";
}

// Only transfer positions, never arbitrary Python source in the line protocol.
// The host resolves these spans against its immutable snapshot.
void sg_fact(bool repeated, bool first_clause) {
  if (!facts)
    return;
  TSNode text = node;
  const char *kind = sg_kind(), *role = sg_field();
  if (is(node, "assignment") || is(node, "augmented_assignment") ||
      is(node, "for_statement") || is(node, "named_expression")) {
    TSNode lhs = field(node, is(node, "named_expression") ? "name" : "left");
    if (!ts_node_is_null(lhs) && !is(lhs, "subscript")) {
      TSNode rhs = field(node, "right");
      bool indexed =
          is(node, "assignment") && (is(rhs, "dictionary") || is(rhs, "set"));
      printf("@%u 1 0 %s %s %u %u\n", depth,
             is(lhs, "attribute") ? "write" : "target",
             indexed ? "indexed" : "-", ts_node_start_byte(lhs),
             ts_node_end_byte(lhs));
    }
  }
  if (!strcmp(role, "parameters") || !strcmp(role, "return_type") ||
      !strcmp(role, "type_parameters"))
    kind = "omit";
  else if (!strcmp(role, "alias"))
    kind = "bind";
  else if (is(node, "class_definition")) {
    kind = "class";
  } else if (is(node, "function_definition")) {
    if (is(ts_node_child(node, 0), "async"))
      kind = "coroutine";
    text = field(node, "name");
  } else if (is(node, "call")) {
    role = repeated ? "repeated" : "once";
    text = field(node, "function");
    if (!is(text, "identifier"))
      kind = "dynamic";
  } else if (is(node, "for_statement") || is(node, "while_statement"))
    kind = "loop";
  else if (is(node, "await"))
    kind = "await";
  else if (is(node, "block") || is(node, "else_clause"))
    kind = "region";
  else if (is(node, "lambda") || is(node, "decorated_definition"))
    kind = "skip";
  else if (is(node, "generator_expression"))
    kind = "generator";
  else if (is(node, "list_comprehension") || is(node, "set_comprehension") ||
           is(node, "dictionary_comprehension"))
    kind = "comprehension";
  else if (first_clause) {
    // The target runs once per item. Its end separates target expressions
    // from the immediately evaluated iterable in the enclosing scope.
    text = field(node, "left");
    kind = "first_clause";
  } else if (is(node, "global_statement") || is(node, "nonlocal_statement") ||
           is(node, "match_statement") || is(node, "delete_statement") ||
           is(node, "type_alias_statement"))
    kind = "opaque";
  else if (!strcmp(role, "condition") && !is(node, "comparison_operator"))
    kind = "region";
  else if (!is(node, "import_from_statement") &&
           !is(node, "import_statement") && !is(node, "yield") &&
           !is(node, "comparison_operator"))
    return;
  else if (is(node, "comparison_operator")) {
    if (sg_membership()) {
      kind = "membership";
      if (ts_node_child_count(node) == 3) {
        text = ts_node_child(node, 2);
        if (is(text, "dictionary") || is(text, "set"))
          kind = "region";
      }
    } else if (!strcmp(role, "condition"))
      kind = "region";
    else
      return;
  }
  TSPoint p = ts_node_start_point(node);
  // A fact may describe only the callee or declaration name. Also send the
  // enclosing node's end so the reader can leave it across omitted siblings.
  printf("@%u %u %u %s %s %u %u %u\n", depth, p.row + 1, p.column, kind,
         *role ? role : "-", ts_node_start_byte(text),
         is(node, "class_definition") ? ts_node_start_byte(field(node, "body"))
                                      : ts_node_end_byte(text),
         ts_node_end_byte(node));
}
