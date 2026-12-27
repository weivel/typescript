cmake_minimum_required(VERSION 3.15)
project(weivel_test_reels C)

set(WEIVEL_STANDARD_SOURCE_DIR "" CACHE PATH "The standard checkout whose headers the library includes")
set(WEIVEL_CORE_SOURCE_DIR "" CACHE PATH "The core checkout the standard's headers include")
foreach(required WEIVEL_STANDARD_SOURCE_DIR WEIVEL_CORE_SOURCE_DIR)
    if(NOT EXISTS ${${required}})
        message(FATAL_ERROR "${required} is not set to a directory")
    endif()
endforeach()

add_library(weivel_test_reels SHARED reels.c)
set_target_properties(weivel_test_reels PROPERTIES C_STANDARD 11 C_VISIBILITY_PRESET hidden
    RUNTIME_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin RUNTIME_OUTPUT_DIRECTORY_RELEASE ${PROJECT_BINARY_DIR}/bin/Release
    LIBRARY_OUTPUT_DIRECTORY ${PROJECT_BINARY_DIR}/bin LIBRARY_OUTPUT_DIRECTORY_RELEASE ${PROJECT_BINARY_DIR}/bin/Release)
target_include_directories(weivel_test_reels PRIVATE ${WEIVEL_STANDARD_SOURCE_DIR}/include ${WEIVEL_CORE_SOURCE_DIR}/include)
if(MSVC)
    target_compile_options(weivel_test_reels PRIVATE /W4 /WX)
else()
    target_compile_options(weivel_test_reels PRIVATE -Wall -Wextra -Werror)
endif()
