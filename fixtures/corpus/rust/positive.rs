---cargo
[package]
edition = "2024"
---
fn lookup(items: &[i32], wanted: i32) -> i32 {
    let _ = str!["answer"];
    for value in items {
        if items.contains(&wanted) { return *value; }
    }
    -1
}
