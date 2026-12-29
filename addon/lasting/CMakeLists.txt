cmake_minimum_required(VERSION 3.15)
project(weivel_test_lasting C)

add_library(lasting SHARED lasting.c)
set_target_properties(lasting PROPERTIES C_STANDARD 11 C_EXTENSIONS OFF C_VISIBILITY_PRESET hidden
    RUNTIME_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin LIBRARY_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin)
if(MSVC)
    target_compile_options(lasting PRIVATE /W4 /WX /utf-8)
else()
    target_compile_options(lasting PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()
