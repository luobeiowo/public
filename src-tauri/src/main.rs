// 在 Windows Release 构建中隐藏控制台黑框
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    human_ai_studio_lib::run()
}
